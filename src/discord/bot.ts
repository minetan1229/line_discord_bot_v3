import {
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  Client,
  Events,
  GatewayIntentBits,
  type Interaction,
  MessageFlags,
  type ModalSubmitInteraction,
  REST,
  Routes,
} from 'discord.js';
import type { PermissionRole } from '../db/index.js';
import { handleAutocompleteInteraction } from './autocomplete.js';
import { buildAllCommandPayloads, buildCommandSpecs, type CommandSpec } from './commands.js';
import { DeliveryController, RESUME_QR_BUTTON_PREFIX } from './delivery.js';
import { AsyncSemaphore, CooldownGuard, InFlightLock } from './guards.js';
import {
  handleAdminCommand,
  handleDbResetModalSubmit,
  handleLogsDeleteButton,
} from './handlers/adminHandlers.js';
import { defaultGenerateQrBuffer, formatError, type HandlerContext } from './handlers/context.js';
import { handleLineCommand, handleLogoutLineButton } from './handlers/lineHandlers.js';
import {
  handlePayPayBuyModalSubmit,
  handleShopBuyButton,
  handleShopPayPayCommand,
  handleSubPayModalSubmit,
} from './handlers/shopPayPayHandlers.js';
import type { PendingLogsDelete } from './modals.js';
import type { CommandRole, DiscordBotDeps } from './types.js';

export interface DiscordBotAdapterOptions {
  deps: DiscordBotDeps;
  cooldownGuard?: CooldownGuard;
  inFlightLock?: InFlightLock;
  externalApiSemaphore?: AsyncSemaphore;
  qrEditSemaphore?: AsyncSemaphore;
  commandCooldownMs?: number;
}

export class DiscordBotAdapter {
  private deps: DiscordBotDeps;
  private readonly client: Client;
  private readonly specsByName = new Map<string, CommandSpec>();
  private readonly cooldownGuard: CooldownGuard;
  private readonly inFlightLock: InFlightLock;
  private readonly externalApiSemaphore: AsyncSemaphore;
  private readonly qrEditSemaphore: AsyncSemaphore;
  private readonly pendingLogsDeletes = new Map<string, PendingLogsDelete>();
  private readonly commandCooldownMs: number;
  private readonly now: () => number;
  private delivery: DeliveryController;
  private listenerAttached = false;

  constructor(options: DiscordBotAdapterOptions) {
    this.deps = options.deps;
    this.client =
      options.deps.client ??
      new Client({
        intents: [GatewayIntentBits.Guilds],
      });
    this.deps = { ...options.deps, client: this.client };
    this.now = options.deps.now ?? (() => Date.now());
    this.cooldownGuard = options.cooldownGuard ?? new CooldownGuard({ now: this.now });
    this.inFlightLock = options.inFlightLock ?? new InFlightLock();
    this.externalApiSemaphore = options.externalApiSemaphore ?? new AsyncSemaphore(4);
    this.qrEditSemaphore = options.qrEditSemaphore ?? new AsyncSemaphore(3);
    this.commandCooldownMs = options.commandCooldownMs ?? 1_500;

    for (const spec of buildCommandSpecs()) {
      this.specsByName.set(spec.name, spec);
    }

    this.delivery = this.createDeliveryController(this.deps);
  }

  private createDeliveryController(deps: DiscordBotDeps): DeliveryController {
    return new DeliveryController({
      client: this.client,
      settingsRepo: deps.repos.settingsRepo,
      ordersRepo: deps.repos.ordersRepo,
      permissionsRepo: deps.repos.permissionsRepo,
      auditLogsRepo: deps.repos.auditLogsRepo,
      transferQrService: deps.transferQrService,
      defaultDeliveryChannelId: deps.config.deliveryChannelId,
      defaultAuditChannelId: deps.config.auditChannelId,
      qrEditSemaphore: this.qrEditSemaphore,
      inFlightLock: this.inFlightLock,
    });
  }

  getClient(): Client {
    return this.client;
  }

  getDeliveryController(): DeliveryController {
    return this.delivery;
  }

  getCooldownGuard(): CooldownGuard {
    return this.cooldownGuard;
  }

  getInFlightLock(): InFlightLock {
    return this.inFlightLock;
  }

  getExternalApiSemaphore(): AsyncSemaphore {
    return this.externalApiSemaphore;
  }

  rebindDeps(nextDeps: DiscordBotDeps): void {
    this.deps = { ...nextDeps, client: this.client };
    this.delivery = this.createDeliveryController(this.deps);
  }

  attachListeners(): void {
    if (this.listenerAttached) {
      return;
    }
    this.listenerAttached = true;
    this.client.on(Events.InteractionCreate, (interaction) => {
      void this.handleInteraction(interaction).catch((err) => {
        this.deps.repos.auditLogsRepo.record({
          category: 'auth',
          event: 'discord_interaction_unhandled_error',
          summary: `Unhandled interaction error: ${formatError(err)}`,
        });
      });
    });
  }

  async start(token: string): Promise<void> {
    this.attachListeners();
    this.cooldownGuard.startAutoCleanup();
    this.delivery.setShuttingDown(false);
    await this.client.login(token);
  }

  async stop(): Promise<void> {
    this.delivery.setShuttingDown(true);
    this.cooldownGuard.stopAutoCleanup();
    await this.client.destroy();
  }

  async registerCommands(token?: string): Promise<number> {
    const payloads = buildAllCommandPayloads();
    const guildId = this.deps.repos.settingsRepo.get('guild_id') ?? this.deps.config.guildId;

    if (this.client.application?.commands) {
      if (guildId) {
        await this.client.application.commands.set(payloads, guildId);
      } else {
        await this.client.application.commands.set(payloads);
      }
      return payloads.length;
    }

    const resolvedToken = token ?? this.client.token;
    const clientId = this.deps.config.discordClientId;
    if (resolvedToken && clientId) {
      const rest = new REST({ version: '10' }).setToken(resolvedToken);
      const route = guildId
        ? Routes.applicationGuildCommands(clientId, guildId)
        : Routes.applicationCommands(clientId);
      await rest.put(route, { body: payloads });
      return payloads.length;
    }

    return 0;
  }

  resolveUserRole(userId: string): PermissionRole {
    const perm = this.deps.repos.permissionsRepo.getPermission(userId);
    const currentTime = this.now();
    if (perm?.role === 'admin') {
      return 'admin';
    }
    if (
      perm?.role === 'bot_ob' &&
      (perm.expires_at === null || perm.expires_at > currentTime)
    ) {
      return 'bot_ob';
    }
    const activeSubs = this.deps.repos.subscriptionsRepo
      .listByUser(userId)
      .some((sub) => sub.status === 'active' && sub.current_period_end >= currentTime);
    if (activeSubs) {
      return 'bot_ob';
    }
    return 'common';
  }

  isAdmin(userId: string): boolean {
    return this.deps.repos.permissionsRepo.isAdmin(userId);
  }

  private hasCommandAccess(userId: string, minRole: CommandRole): boolean {
    if (minRole === 'setup') {
      return !this.deps.repos.permissionsRepo.hasAdmin();
    }
    if (minRole === 'common') {
      return true;
    }
    const role = this.resolveUserRole(userId);
    if (minRole === 'bot_ob') {
      return role === 'bot_ob' || role === 'admin';
    }
    return role === 'admin';
  }

  private createHandlerContext(): HandlerContext {
    return {
      getDeps: () => this.deps,
      getDelivery: () => this.delivery,
      cooldownGuard: this.cooldownGuard,
      inFlightLock: this.inFlightLock,
      externalApiSemaphore: this.externalApiSemaphore,
      pendingLogsDeletes: this.pendingLogsDeletes,
      resolveUserRole: (userId) => this.resolveUserRole(userId),
      isAdmin: (userId) => this.isAdmin(userId),
      generateQrBuffer: this.deps.generateQrBuffer ?? defaultGenerateQrBuffer,
      assignDiscordRole: (userId, roleId, action) =>
        this.assignDiscordRole(userId, roleId, action),
      now: this.now,
    };
  }

  private async assignDiscordRole(
    userId: string,
    roleId: string,
    action: 'add' | 'remove',
  ): Promise<void> {
    const guildId = this.deps.repos.settingsRepo.get('guild_id') ?? this.deps.config.guildId;
    if (!guildId || !this.client.guilds) {
      return;
    }
    try {
      const guild = await this.client.guilds.fetch(guildId);
      const member = await guild.members.fetch(userId);
      if (action === 'add') {
        await member.roles.add(roleId);
      } else {
        await member.roles.remove(roleId);
      }
    } catch (err) {
      this.deps.repos.auditLogsRepo.record({
        category: 'auth',
        event: `discord_role_${action}_failed`,
        targetId: userId,
        summary: `Failed to ${action} Discord role ${roleId} for user ${userId}: ${formatError(err)}`,
      });
    }
  }

  async handleInteraction(interaction: Interaction): Promise<void> {
    if (interaction.isAutocomplete()) {
      await this.handleAutocomplete(interaction);
      return;
    }
    if (interaction.isChatInputCommand()) {
      await this.handleChatInputCommand(interaction);
      return;
    }
    if (interaction.isButton()) {
      await this.handleButtonInteraction(interaction);
      return;
    }
    if (interaction.isModalSubmit()) {
      await this.handleModalSubmitInteraction(interaction);
    }
  }

  private async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const admin = this.isAdmin(interaction.user.id);
    await handleAutocompleteInteraction(interaction, admin, this.deps.repos);
  }

  private async handleChatInputCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const spec = this.specsByName.get(interaction.commandName);
    if (!spec) {
      await interaction.reply({
        content: `未知のコマンドです: \`/${interaction.commandName}\``,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const userId = interaction.user.id;
    if (!this.hasCommandAccess(userId, spec.minRole)) {
      const deniedMsg =
        spec.minRole === 'setup'
          ? '管理者は既に登録されているため、`/set_admin` はロックされています。'
          : `このコマンドの実行には \`${spec.minRole}\` 権限が必要です。`;
      await interaction.reply({
        content: deniedMsg,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (spec.name === 'ping') {
      const limit = this.cooldownGuard.checkRollingLimit(`ping:${userId}`, 3, 60_000);
      if (!limit.allowed) {
        this.deps.repos.auditLogsRepo.record({
          category: 'load',
          event: 'ping_rate_limited',
          actorDiscordId: userId,
          summary: `User ${userId} exceeded /ping rate limit (3/min)`,
        });
        await interaction.reply({
          content: `/ping のレート制限（3回/分）に達しました。${Math.ceil(limit.retryAfterMs / 1000)}秒後に再試行してください。`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
    } else if (spec.name !== 'help') {
      const cooldown = this.cooldownGuard.checkCooldown(
        `cmd:${userId}:${spec.name}`,
        this.commandCooldownMs,
      );
      if (!cooldown.allowed) {
        await interaction.reply({
          content: `コマンドの連続実行制限中です。${Math.ceil(cooldown.retryAfterMs / 1000)}秒後に再試行してください。`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
    }

    if (!spec.usesModal) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }

    const ctx = this.createHandlerContext();
    try {
      const handled =
        (await handleAdminCommand(interaction, ctx)) ||
        (await handleLineCommand(interaction, ctx)) ||
        (await handleShopPayPayCommand(interaction, ctx));

      if (!handled && interaction.deferred) {
        await interaction.editReply('未処理のコマンドです。');
      }
    } catch (err) {
      const errorMsg = `コマンド実行エラー: ${formatError(err)}`;
      this.deps.repos.auditLogsRepo.record({
        category: 'auth',
        event: 'discord_command_error',
        actorDiscordId: userId,
        targetId: spec.name,
        summary: `Error executing /${spec.name}: ${formatError(err)}`,
      });
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(errorMsg).catch(() => undefined);
      } else {
        await interaction
          .reply({ content: errorMsg, flags: MessageFlags.Ephemeral })
          .catch(() => undefined);
      }
    }
  }

  private async handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
    const ctx = this.createHandlerContext();
    if (interaction.customId.startsWith(RESUME_QR_BUTTON_PREFIX)) {
      await this.delivery.handleResumeButton(interaction);
      return;
    }
    if (await handleLogsDeleteButton(interaction, ctx)) {
      return;
    }
    if (await handleLogoutLineButton(interaction, ctx)) {
      return;
    }
    if (await handleShopBuyButton(interaction, ctx)) {
      return;
    }
  }

  private async handleModalSubmitInteraction(interaction: ModalSubmitInteraction): Promise<void> {
    const ctx = this.createHandlerContext();
    if (await handleDbResetModalSubmit(interaction, ctx)) {
      return;
    }
    if (await handlePayPayBuyModalSubmit(interaction, ctx)) {
      return;
    }
    if (await handleSubPayModalSubmit(interaction, ctx)) {
      return;
    }
  }
}
