import type { ApplicationCommandOptionChoiceData, AutocompleteInteraction } from 'discord.js';
import type { DiscordRepositories } from './types.js';

const MAX_CHOICES = 25;

function truncateChoiceText(text: string, maxLength: number = 100): string {
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength - 3)}...`;
}

function toChoice(name: string, value: string): ApplicationCommandOptionChoiceData<string> {
  return {
    name: truncateChoiceText(name, 100),
    value: truncateChoiceText(value, 100),
  };
}

export function buildAutocompleteChoices(
  commandName: string,
  optionName: string,
  query: string,
  userId: string,
  isAdmin: boolean,
  repos: DiscordRepositories,
): Array<ApplicationCommandOptionChoiceData<string>> {
  if (optionName === 'uuid') {
    const scope = isAdmin
      ? ({ isAdmin: true } as const)
      : ({ isAdmin: false, ownerDiscordId: userId } as const);
    return repos.sessionsRepo
      .autocompleteSessions(query, scope)
      .slice(0, MAX_CHOICES)
      .map((session) =>
        toChoice(
          `${session.display_name} (${session.status}/${session.purpose}) [${session.uuid.slice(0, 8)}]`,
          session.uuid,
        ),
      );
  }

  if (optionName === 'group') {
    const scope = isAdmin
      ? ({ isAdmin: true } as const)
      : ({ isAdmin: false, ownerDiscordId: userId } as const);
    return repos.groupsRepo
      .autocompleteGroups(query, scope)
      .slice(0, MAX_CHOICES)
      .map((group) =>
        toChoice(
          `${group.name} (${group.bot_type}) [${group.group_id.slice(0, 8)}]`,
          group.group_id,
        ),
      );
  }

  if (optionName === 'product') {
    const activeOnly = commandName !== 'shop_manage';
    if (commandName === 'shop_manage' && !isAdmin) {
      return [];
    }
    return repos.productsRepo
      .autocompleteProducts(query, activeOnly)
      .slice(0, MAX_CHOICES)
      .map((product) =>
        toChoice(
          `${product.name} (${product.price_jpy}円/${product.kind}${product.is_active === 1 ? '' : '/停止'})`,
          product.product_id,
        ),
      );
  }

  if (optionName === 'order_id') {
    if (!isAdmin) {
      return [];
    }
    return repos.ordersRepo
      .autocompleteOrders(query)
      .slice(0, MAX_CHOICES)
      .map((order) =>
        toChoice(
          `${order.order_id.slice(0, 8)} (${order.status}/${order.amount_jpy}円)`,
          order.order_id,
        ),
      );
  }

  if (optionName === 'log_id') {
    if (!isAdmin) {
      return [];
    }
    return repos.paypayLogsRepo
      .autocompleteLogs(query)
      .slice(0, MAX_CHOICES)
      .map((log) =>
        toChoice(
          `${log.log_id.slice(0, 8)} (${log.action}/${log.amount_jpy}円/${log.status})`,
          log.log_id,
        ),
      );
  }

  if (optionName === 'sub_id') {
    if (commandName === 'sub_manage' && !isAdmin) {
      return [];
    }
    const filterUserId = commandName === 'sub_manage' || isAdmin ? undefined : userId;
    return repos.subscriptionsRepo
      .autocompleteSubscriptions(query, filterUserId)
      .slice(0, MAX_CHOICES)
      .map((sub) =>
        toChoice(
          `${sub.sub_id.slice(0, 8)} (${sub.status}/${sub.monthly_price_jpy}円)`,
          sub.sub_id,
        ),
      );
  }

  return [];
}

export async function handleAutocompleteInteraction(
  interaction: AutocompleteInteraction,
  isAdmin: boolean,
  repos: DiscordRepositories,
): Promise<void> {
  const focused = interaction.options.getFocused(true);
  const choices = buildAutocompleteChoices(
    interaction.commandName,
    focused.name,
    String(focused.value ?? ''),
    interaction.user.id,
    isAdmin,
    repos,
  ).slice(0, MAX_CHOICES);

  await interaction.respond(choices);
}
