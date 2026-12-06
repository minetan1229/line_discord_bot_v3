import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AwsWafSolver } from './awswaf.js';
import {
  extractOtlAuthCode,
  formatPayPayLinkUrl,
  normalizePayPayLinkId,
  validatePasscode,
} from './link.js';
import { UndiciPayPayTransport } from './transport.js';
import {
  PayPayAuthError,
  PayPayError,
  PayPayNetworkError,
  PayPayValidationError,
  type IAwsWafSolver,
  type IPayPayClient,
  type IPayPayTransport,
  type PayPayBalanceInfo,
  type PayPayCookieRecord,
  type PayPayCreateLinkResult,
  type PayPayLinkInfo,
  type PayPayLoginResult,
  type PayPayReceiveResult,
  type PayPaySessionState,
  type PayPayTransportResponse,
} from './types.js';

const APP_BASE_URL = 'https://app4.paypay.ne.jp';
const PORTAL_BASE_URL = 'https://www.paypay.ne.jp';
const CLIENT_ID = 'pay2-mobile-app-client';
const REDIRECT_URI = 'paypay://oauth2/callback';
const DEFAULT_APP_VERSION = '5.72.2';
const SESSION_STATE_VERSION = 1;

export interface PayPayMobileClientOptions {
  transport?: IPayPayTransport;
  awsWafSolver?: IAwsWafSolver;
  proxyUrl?: string;
  appVersion?: string;
  deviceUuid?: string;
  clientUuid?: string;
  registeredDevice?: boolean;
  accessToken?: string;
  refreshToken?: string;
  timeoutMs?: number;
  enableWafSolver?: boolean;
}

interface PayPayApiHeader {
  resultCode?: string;
  resultMessage?: string;
}

interface PayPayApiResponse<T = Record<string, unknown>> {
  header?: PayPayApiHeader;
  payload?: T;
  error?: {
    backendResultCode?: string;
    displayErrorResponse?: {
      description?: string;
      title?: string;
    };
  };
  [key: string]: unknown;
}

function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256')
    .update(codeVerifier, 'ascii')
    .digest('base64url');
  return { codeVerifier, codeChallenge };
}

function randomVector(
  r1: [number, number],
  r2: [number, number],
  r3: [number, number],
): string {
  const sample = (min: number, max: number) =>
    (min + Math.random() * (max - min)).toFixed(8);
  return `${sample(r1[0], r1[1])}_${sample(r2[0], r2[1])}_${sample(r3[0], r3[1])}`;
}

function generateSentryHeaders(appVersion: string): Record<string, string> {
  const traceId = randomUUID().replace(/-/g, '');
  const spanId = randomUUID().replace(/-/g, '').slice(16);
  return {
    'sentry-trace': `${traceId}-${spanId}`,
    traceparent: `00-${traceId}-${spanId}-00`,
    baggage:
      `sentry-environment=Production,sentry-public_key=paypay,` +
      `sentry-release=consumer-android%40${appVersion},` +
      `sentry-sample_rand=${Math.random()},` +
      `sentry-trace_id=${traceId}`,
  };
}

function parseOAuthCallbackCode(redirectUrl: string): string {
  const prefix = `${REDIRECT_URI}?`;
  if (!redirectUrl.startsWith(prefix)) {
    throw new PayPayAuthError('Unexpected OAuth2 redirect URI format');
  }
  const params = new URLSearchParams(redirectUrl.slice(prefix.length));
  const code = params.get('code');
  if (!code) {
    throw new PayPayAuthError('Missing authorization code in redirect URI');
  }
  return code;
}

function buildUrl(base: string, path: string, query?: Record<string, string>): string {
  const url = new URL(path, base);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      url.searchParams.set(k, v);
    }
  }
  return url.toString();
}

export class PayPayMobileClient implements IPayPayClient {
  private readonly transport: IPayPayTransport;
  private readonly awsWafSolver: IAwsWafSolver;
  private readonly appVersion: string;
  private readonly timeoutMs: number;
  private readonly enableWafSolver: boolean;

  private deviceUuid: string;
  private clientUuid: string;
  private registeredDevice: boolean;
  private accessToken: string | null;
  private refreshToken: string | null;
  private codeVerifier: string | null = null;
  private cookies: Map<string, PayPayCookieRecord> = new Map();
  private updatedAt: number = Date.now();

  constructor(options?: PayPayMobileClientOptions) {
    this.transport =
      options?.transport ??
      new UndiciPayPayTransport({
        proxyUrl: options?.proxyUrl,
        defaultTimeoutMs: options?.timeoutMs,
      });
    this.awsWafSolver = options?.awsWafSolver ?? new AwsWafSolver(this.transport);
    this.appVersion = options?.appVersion ?? DEFAULT_APP_VERSION;
    this.timeoutMs = options?.timeoutMs ?? 15000;
    this.enableWafSolver = options?.enableWafSolver ?? true;

    this.deviceUuid = options?.deviceUuid ?? randomUUID();
    this.clientUuid = options?.clientUuid ?? randomUUID();
    this.registeredDevice = options?.registeredDevice ?? Boolean(options?.deviceUuid);
    this.accessToken = options?.accessToken ?? null;
    this.refreshToken = options?.refreshToken ?? null;
  }

  exportSession(): PayPaySessionState {
    return {
      version: SESSION_STATE_VERSION,
      accessToken: this.accessToken,
      refreshToken: this.refreshToken,
      deviceUuid: this.deviceUuid,
      clientUuid: this.clientUuid,
      registeredDevice: this.registeredDevice,
      codeVerifier: this.codeVerifier,
      cookies: Array.from(this.cookies.values()).map((c) => ({ ...c })),
      updatedAt: this.updatedAt,
    };
  }

  importSession(session: PayPaySessionState): void {
    if (!session || session.version !== SESSION_STATE_VERSION) {
      throw new PayPayValidationError('Unsupported PayPay session state version');
    }
    if (!session.deviceUuid || !session.clientUuid) {
      throw new PayPayValidationError('Invalid PayPay session UUIDs');
    }
    this.accessToken = session.accessToken ?? null;
    this.refreshToken = session.refreshToken ?? null;
    this.deviceUuid = session.deviceUuid;
    this.clientUuid = session.clientUuid;
    this.registeredDevice = Boolean(session.registeredDevice);
    this.codeVerifier = session.codeVerifier ?? null;
    this.cookies.clear();
    if (Array.isArray(session.cookies)) {
      for (const cookie of session.cookies) {
        if (cookie && cookie.name && cookie.domain) {
          this.setCookieRecord(cookie);
        }
      }
    }
    this.updatedAt = session.updatedAt ?? Date.now();
  }

  async login(phone: string, password: string): Promise<PayPayLoginResult> {
    const normalizedPhone = phone.replace(/-/g, '').trim();
    if (!normalizedPhone || !password) {
      throw new PayPayValidationError('Phone number and password are required');
    }

    this.accessToken = null;
    this.refreshToken = null;
    const pkce = generatePkcePair();
    this.codeVerifier = pkce.codeVerifier;
    const state = generatePkcePair().codeVerifier;

    const parBody = new URLSearchParams({
      clientId: CLIENT_ID,
      clientAppVersion: this.appVersion,
      clientOsVersion: '29.0.0',
      clientOsType: 'ANDROID',
      redirectUri: REDIRECT_URI,
      responseType: 'code',
      state,
      codeChallenge: pkce.codeChallenge,
      codeChallengeMethod: 'S256',
      scope: 'REGULAR',
      tokenVersion: 'v2',
      prompt: '',
      uiLocales: 'ja',
    }).toString();

    const parRes = await this.requestAppApi<{ requestUri?: string }>(
      'POST',
      '/bff/v2/oauth2/par',
      {
        query: { payPayLang: 'ja' },
        body: parBody,
        contentType: 'application/x-www-form-urlencoded',
        requireAuth: false,
      },
    );
    const requestUri = parRes.payload?.requestUri;
    if (!requestUri) {
      throw new PayPayAuthError('Missing requestUri from PayPay PAR endpoint', {
        raw: parRes,
      });
    }

    await this.requestPortalHtml(
      buildUrl(PORTAL_BASE_URL, '/portal/api/v2/oauth2/authorize', {
        client_id: CLIENT_ID,
        request_uri: requestUri,
      }),
    );

    const signInPage = await this.requestPortalHtml(
      buildUrl(PORTAL_BASE_URL, '/portal/oauth2/sign-in', {
        client_id: CLIENT_ID,
        mode: 'landing',
      }),
    );
    if (signInPage.status >= 400) {
      throw new PayPayAuthError(`Failed to load PayPay sign-in page (${signInPage.status})`);
    }

    const parCheck = await this.requestPortalJson(
      'GET',
      buildUrl(PORTAL_BASE_URL, '/portal/api/v2/oauth2/par/check'),
      {
        referer: buildUrl(PORTAL_BASE_URL, '/portal/oauth2/sign-in', {
          client_id: CLIENT_ID,
          mode: 'landing',
        }),
      },
    );
    this.assertPortalSuccess(parCheck);

    const signInRes = await this.requestPortalJson<{ redirectUrl?: string }>(
      'POST',
      buildUrl(PORTAL_BASE_URL, '/portal/api/v2/oauth2/sign-in/password'),
      {
        referer: buildUrl(PORTAL_BASE_URL, '/portal/oauth2/sign-in', {
          client_id: CLIENT_ID,
          mode: 'landing',
        }),
        includeClientInfo: true,
        jsonBody: {
          username: normalizedPhone,
          password,
          signInAttemptCount: 1,
        },
      },
    );
    this.assertPortalSuccess(signInRes);

    const redirectUrl = signInRes.payload?.redirectUrl;
    if (this.registeredDevice && redirectUrl) {
      const authCode = parseOAuthCallbackCode(redirectUrl);
      return this.exchangeOAuthCode(authCode);
    }

    const updateInit = await this.requestPortalJson(
      'POST',
      buildUrl(PORTAL_BASE_URL, '/portal/api/v2/oauth2/extension/code-grant/update'),
      {
        referer: buildUrl(PORTAL_BASE_URL, '/portal/oauth2/sign-in', {
          client_id: CLIENT_ID,
          mode: 'landing',
        }),
        includeClientInfo: true,
        jsonBody: {},
      },
    );
    this.assertPortalSuccess(updateInit);

    const nav2fa = await this.requestPortalJson(
      'POST',
      buildUrl(PORTAL_BASE_URL, '/portal/api/v2/oauth2/extension/code-grant/update'),
      {
        referer: buildUrl(PORTAL_BASE_URL, '/portal/oauth2/verification-method', {
          client_id: CLIENT_ID,
          mode: 'navigation-2fa',
        }),
        includeClientInfo: true,
        jsonBody: {
          params: {
            extension_id: 'user-main-2fa-v1',
            data: {
              type: 'SELECT_FLOW',
              payload: {
                flow: 'OTL',
                sign_in_method: 'MOBILE',
                base_url: `${PORTAL_BASE_URL}/portal/oauth2/l`,
              },
            },
          },
        },
      },
    );
    this.assertPortalSuccess(nav2fa);

    const otlPoll = await this.requestPortalJson(
      'POST',
      buildUrl(
        PORTAL_BASE_URL,
        '/portal/api/v2/oauth2/extension/code-grant/side-channel/next-action-polling',
      ),
      {
        referer: buildUrl(PORTAL_BASE_URL, '/portal/oauth2/otl-request', {
          client_id: CLIENT_ID,
          mode: 'navigation-2fa',
        }),
        includeClientInfo: true,
        jsonBody: { waitUntil: 'PT5S' },
      },
    );
    this.assertPortalSuccess(otlPoll);
    this.updatedAt = Date.now();

    return {
      status: 'requires_2fa',
      accessToken: null,
      refreshToken: null,
      deviceUuid: this.deviceUuid,
      clientUuid: this.clientUuid,
    };
  }

  async loginAcceptUrl(authUrl: string): Promise<PayPayLoginResult> {
    if (!this.codeVerifier) {
      throw new PayPayAuthError('No pending login flow; call login() first');
    }

    const otlCode = extractOtlAuthCode(authUrl);
    const referer = buildUrl(PORTAL_BASE_URL, '/portal/oauth2/l', {
      id: otlCode,
      client_id: CLIENT_ID,
    });

    const verifyRes = await this.requestPortalJson(
      'POST',
      buildUrl(PORTAL_BASE_URL, '/portal/api/v2/oauth2/extension/sign-in/2fa/otl/verify'),
      {
        referer,
        includeClientInfo: true,
        jsonBody: { code: otlCode },
      },
    );
    this.assertPortalSuccess(verifyRes);

    const completeRes = await this.requestPortalJson<{ redirect_uri?: string }>(
      'POST',
      buildUrl(PORTAL_BASE_URL, '/portal/api/v2/oauth2/extension/code-grant/update'),
      {
        referer,
        includeClientInfo: true,
        jsonBody: {
          params: {
            extension_id: 'user-main-2fa-v1',
            data: {
              type: 'COMPLETE_OTL',
              payload: null,
            },
          },
        },
      },
    );
    this.assertPortalSuccess(completeRes);

    const redirectUri = completeRes.payload?.redirect_uri;
    if (!redirectUri) {
      throw new PayPayAuthError('Missing redirect_uri after OTL verification', {
        raw: completeRes,
      });
    }

    const authCode = parseOAuthCallbackCode(redirectUri);
    return this.exchangeOAuthCode(authCode);
  }

  async getBalance(): Promise<PayPayBalanceInfo> {
    this.requireAccessToken();
    const res = await this.requestAppApi<{
      walletDetail?: {
        emoneyBalanceInfo?: { balance?: number | null };
        prepaidBalanceInfo?: { balance?: number };
        cashBackBalanceInfo?: { balance?: number };
      };
      walletSummary?: {
        allTotalBalanceInfo?: { balance?: number };
        usableBalanceInfoWithoutCashback?: { balance?: number };
      };
      payPayBankInfo?: { amount?: number | null };
    }>('GET', '/bff/v1/getBalanceInfo', {
      query: {
        includePendingBonusLite: 'false',
        includePending: 'true',
        noCache: 'true',
        includeKycInfo: 'true',
        includePayPaySecuritiesInfo: 'true',
        includePointInvestmentInfo: 'true',
        includePayPayBankInfo: 'true',
        includeGiftVoucherInfo: 'true',
        payPayLang: 'ja',
      },
    });

    const payload = res.payload ?? {};
    const money = payload.walletDetail?.emoneyBalanceInfo?.balance ?? null;
    const moneyLite = payload.walletDetail?.prepaidBalanceInfo?.balance ?? 0;
    const allBalance = payload.walletSummary?.allTotalBalanceInfo?.balance ?? 0;
    const usableBalance =
      payload.walletSummary?.usableBalanceInfoWithoutCashback?.balance ?? 0;
    const points = payload.walletDetail?.cashBackBalanceInfo?.balance ?? 0;
    const bankBalance = payload.payPayBankInfo?.amount ?? null;

    return {
      money,
      moneyLite,
      allBalance,
      usableBalance,
      points,
      bankBalance,
      raw: res,
    };
  }

  async linkCheck(linkUrlOrId: string): Promise<PayPayLinkInfo> {
    this.requireAccessToken();
    const linkId = normalizePayPayLinkId(linkUrlOrId);
    const res = await this.fetchP2PLinkInfoRaw(linkId);
    return this.parseLinkInfo(linkId, res);
  }

  async linkReceive(
    linkUrlOrId: string,
    passcode?: string,
  ): Promise<PayPayReceiveResult> {
    this.requireAccessToken();
    const linkId = normalizePayPayLinkId(linkUrlOrId);
    const validatedPasscode = validatePasscode(passcode);

    const linkInfo = await this.linkCheck(linkId);
    if (linkInfo.status !== 'PENDING') {
      throw new PayPayError(`PayPay link is not pending (status=${linkInfo.status})`, {
        code: `LINK_STATUS_${linkInfo.status}`,
        raw: linkInfo.raw,
      });
    }
    if (linkInfo.hasPasscode && !validatedPasscode) {
      throw new PayPayValidationError('Passcode is required for this PayPay link');
    }

    const res = await this.requestAppApi('POST', '/bff/v2/acceptP2PSendMoneyLink', {
      query: {
        payPayLang: 'ja',
        appContext: 'P2PMoneyTransferDetailScreen_linkReceiver',
      },
      jsonBody: {
        requestId: randomUUID(),
        orderId: linkInfo.orderId,
        verificationCode: linkId,
        passcode: linkInfo.hasPasscode ? (validatedPasscode ?? null) : null,
        senderMessageId: linkInfo.messageId,
        senderChannelUrl: linkInfo.chatRoomId,
      },
    });

    return {
      linkId,
      orderId: linkInfo.orderId,
      amount: linkInfo.amount,
      raw: res,
    };
  }

  async createLink(
    amountJpy: number,
    passcode?: string,
  ): Promise<PayPayCreateLinkResult> {
    this.requireAccessToken();
    if (!Number.isInteger(amountJpy) || amountJpy <= 0) {
      throw new PayPayValidationError('amountJpy must be a positive integer');
    }
    const validatedPasscode = validatePasscode(passcode);

    const body: Record<string, unknown> = {
      requestId: randomUUID(),
      amount: amountJpy,
      socketConnection: 'P2P',
      theme: 'default-sendmoney',
      source: 'sendmoney_home_sns',
      ackPhoneCallDetected: false,
    };
    if (validatedPasscode) {
      body.passcode = validatedPasscode;
    }

    const res = await this.requestAppApi<{
      link?: string;
      chatRoomId?: string;
      orderId?: string;
    }>('POST', '/bff/v2/executeP2PSendMoneyLink', {
      query: { payPayLang: 'ja' },
      jsonBody: body,
    });

    const link = res.payload?.link;
    const chatRoomId = res.payload?.chatRoomId ?? '';
    const orderId = res.payload?.orderId ?? '';
    if (!link) {
      throw new PayPayError('PayPay create_link response missing link URL', {
        raw: res,
      });
    }
    const canonicalLink = formatPayPayLinkUrl(link);
    const linkId = normalizePayPayLinkId(canonicalLink);

    return {
      link: canonicalLink,
      linkId,
      chatRoomId,
      orderId,
      amountJpy,
      raw: res,
    };
  }

  private async exchangeOAuthCode(code: string): Promise<PayPayLoginResult> {
    const tokenBody = new URLSearchParams({
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      code,
      codeVerifier: this.codeVerifier ?? '',
    }).toString();

    const tokenRes = await this.requestAppApi<{
      accessToken?: string;
      refreshToken?: string;
    }>('POST', '/bff/v2/oauth2/token', {
      query: { payPayLang: 'ja' },
      body: tokenBody,
      contentType: 'application/x-www-form-urlencoded',
      requireAuth: false,
      omitDeviceLockHeaders: true,
    });

    const accessToken = tokenRes.payload?.accessToken;
    const refreshToken = tokenRes.payload?.refreshToken ?? null;
    if (!accessToken) {
      throw new PayPayAuthError('Missing accessToken from OAuth2 token response', {
        raw: tokenRes,
      });
    }

    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
    this.registeredDevice = true;
    this.codeVerifier = null;
    this.updatedAt = Date.now();

    return {
      status: 'logged_in',
      accessToken: this.accessToken,
      refreshToken: this.refreshToken,
      deviceUuid: this.deviceUuid,
      clientUuid: this.clientUuid,
    };
  }

  private async fetchP2PLinkInfoRaw(
    linkId: string,
  ): Promise<PayPayApiResponse<Record<string, unknown>>> {
    return this.requestAppApi<Record<string, unknown>>('GET', '/bff/v2/getP2PLinkInfo', {
      query: {
        verificationCode: linkId,
        payPayLang: 'ja',
      },
    });
  }

  private parseLinkInfo(
    linkId: string,
    raw: PayPayApiResponse<Record<string, unknown>>,
  ): PayPayLinkInfo {
    const payload = (raw.payload ?? {}) as {
      orderStatus?: string;
      sender?: {
        displayName?: string;
        externalId?: string;
        photoUrl?: string;
      };
      pendingP2PInfo?: {
        orderId?: string;
        amount?: number;
        isSetPasscode?: boolean;
      };
      message?: {
        messageId?: string;
        chatRoomId?: string;
        data?: {
          status?: string;
          subWalletSplit?: {
            senderPrepaidAmount?: number;
            senderEmoneyAmount?: number;
          };
        };
      };
    };

    const orderId = payload.pendingP2PInfo?.orderId;
    const amount = payload.pendingP2PInfo?.amount;
    if (!orderId || typeof amount !== 'number') {
      throw new PayPayError('Incomplete PayPay link info payload', { raw });
    }

    const messageStatus = payload.message?.data?.status ?? payload.orderStatus ?? 'UNKNOWN';
    const status = payload.orderStatus ?? messageStatus;

    return {
      linkId,
      orderId,
      chatRoomId: payload.message?.chatRoomId ?? '',
      messageId: payload.message?.messageId ?? '',
      amount,
      status,
      messageStatus,
      moneyLite: payload.message?.data?.subWalletSplit?.senderPrepaidAmount ?? 0,
      money: payload.message?.data?.subWalletSplit?.senderEmoneyAmount ?? 0,
      hasPasscode: Boolean(payload.pendingP2PInfo?.isSetPasscode),
      senderName: payload.sender?.displayName ?? '',
      senderExternalUserId: payload.sender?.externalId ?? '',
      senderIcon: payload.sender?.photoUrl ?? '',
      raw,
    };
  }

  private requireAccessToken(): string {
    if (!this.accessToken) {
      throw new PayPayAuthError('PayPay client is not authenticated');
    }
    return this.accessToken;
  }

  private buildAppHeaders(options?: {
    contentType?: string;
    includeAuth?: boolean;
    omitDeviceLockHeaders?: boolean;
  }): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: '*/*',
      'Accept-Charset': 'UTF-8',
      'Accept-Encoding': 'gzip',
      'App-Mode': 'domestic_automatic',
      'Client-Mode': 'NORMAL',
      'Client-OS-Release-Version': '10',
      'Client-OS-Type': 'ANDROID',
      'Client-OS-Version': '29.0.0',
      'Client-Type': 'PAYPAYAPP',
      'Client-UUID': this.clientUuid,
      'Client-Version': this.appVersion,
      Connection: 'Keep-Alive',
      'Content-Type': options?.contentType ?? 'application/json',
      'Device-Acceleration': randomVector([-0.35, 0.0], [-0.01, 0.3], [-0.1, 0.1]),
      'Device-Acceleration-2': randomVector([0.01, 0.04], [-0.04, 0.09], [-0.03, 0.1]),
      'Device-App-Check': 'FAILURE - INTEGRITY_FAILURE',
      'Device-Brand-Name': 'KDDI',
      'Device-Hardware-Name': 'qcom',
      'Device-In-Call': 'false',
      'Device-Manufacturer-Name': 'samsung',
      'Device-Name': 'SCV38',
      'Device-Screen-Recording': 'false',
      'Device-Orientation': randomVector([2.2, 2.6], [-0.2, -0.05], [-0.05, 0.1]),
      'Device-Orientation-2': randomVector([2.0, 2.6], [-0.2, -0.05], [-0.05, 0.2]),
      'Device-Rotation': randomVector([-0.8, -0.6], [0.65, 0.8], [-0.12, -0.04]),
      'Device-Rotation-2': randomVector([-0.85, -0.4], [0.53, 0.9], [-0.15, -0.03]),
      'Device-UUID': this.deviceUuid,
      Host: 'app4.paypay.ne.jp',
      'Is-Emulator': 'false',
      'Network-Status': 'WIFI',
      'System-Locale': 'ja',
      Timezone: 'Asia/Tokyo',
      'User-Agent': `PaypayApp/${this.appVersion} Android10`,
      ...generateSentryHeaders(this.appVersion),
    };

    if (!options?.omitDeviceLockHeaders) {
      headers['Device-Lock-App-Setting'] = 'false';
      headers['Device-Lock-Type'] = 'DEVICE';
    }
    if (options?.includeAuth !== false && this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }
    const cookieHeader = this.formatCookieHeader('app4.paypay.ne.jp', '/');
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }

    return headers;
  }

  private buildPortalWebViewUserAgent(): string {
    return (
      'Mozilla/5.0 (Linux; Android 10; SCV38 Build/QP1A.190711.020; wv) ' +
      'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/132.0.6834.163 ' +
      `Mobile Safari/537.36 jp.pay2.app.android/${this.appVersion}`
    );
  }

  private buildPortalHtmlHeaders(urlStr: string): Record<string, string> {
    const parsed = new URL(urlStr);
    const headers: Record<string, string> = {
      Accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
      'Accept-Encoding': 'gzip, deflate, br, zstd',
      'Accept-Language': 'ja-JP,ja;q=0.9',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      Host: parsed.host,
      'is-emulator': 'false',
      Pragma: 'no-cache',
      'sec-ch-ua': '"Not A(Brand";v="8", "Chromium";v="132", "Android WebView";v="132"',
      'sec-ch-ua-mobile': '?1',
      'sec-ch-ua-platform': '"Android"',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
      'User-Agent': this.buildPortalWebViewUserAgent(),
      'X-Requested-With': 'jp.ne.paypay.android.app',
    };
    const cookieHeader = this.formatCookieHeader(parsed.hostname, parsed.pathname);
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }
    return headers;
  }

  private buildPortalJsonHeaders(
    urlStr: string,
    options: { referer: string; includeClientInfo?: boolean; isPost?: boolean },
  ): Record<string, string> {
    const parsed = new URL(urlStr);
    const headers: Record<string, string> = {
      Accept: 'application/json, text/plain, */*',
      'Accept-Encoding': 'gzip, deflate, br, zstd',
      'Accept-Language': 'ja-JP,ja;q=0.9',
      'Cache-Control': 'no-cache',
      'Client-Id': CLIENT_ID,
      'Client-Type': 'PAYPAYAPP',
      Connection: 'keep-alive',
      Host: parsed.host,
      Pragma: 'no-cache',
      Referer: options.referer,
      'sec-ch-ua': '"Not A(Brand";v="8", "Chromium";v="132", "Android WebView";v="132"',
      'sec-ch-ua-mobile': '?1',
      'sec-ch-ua-platform': '"Android"',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Site': 'same-origin',
      'User-Agent': this.buildPortalWebViewUserAgent(),
      'X-Requested-With': 'jp.ne.paypay.android.app',
    };

    if (options.includeClientInfo) {
      headers['Client-OS-Type'] = 'ANDROID';
      headers['Client-OS-Version'] = '29.0.0';
      headers['Client-Version'] = this.appVersion;
    }
    if (options.isPost) {
      headers['Content-Type'] = 'application/json';
      headers.Origin = PORTAL_BASE_URL;
    }
    const cookieHeader = this.formatCookieHeader(parsed.hostname, parsed.pathname);
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }
    return headers;
  }

  private async requestAppApi<T = Record<string, unknown>>(
    method: 'GET' | 'POST',
    path: string,
    options?: {
      query?: Record<string, string>;
      body?: string;
      jsonBody?: Record<string, unknown>;
      contentType?: string;
      requireAuth?: boolean;
      omitDeviceLockHeaders?: boolean;
    },
  ): Promise<PayPayApiResponse<T>> {
    const url = buildUrl(APP_BASE_URL, path, options?.query);
    const headers = this.buildAppHeaders({
      contentType: options?.contentType ?? 'application/json',
      includeAuth: options?.requireAuth !== false,
      omitDeviceLockHeaders: options?.omitDeviceLockHeaders,
    });
    const body =
      options?.jsonBody !== undefined ? JSON.stringify(options.jsonBody) : options?.body;

    const response = await this.transport.request({
      method,
      url,
      headers,
      body,
      timeoutMs: this.timeoutMs,
    });
    this.captureResponseCookies(url, response.headers);

    let parsed: PayPayApiResponse<T>;
    try {
      parsed = JSON.parse(response.body) as PayPayApiResponse<T>;
    } catch (error) {
      throw new PayPayNetworkError(
        `Non-JSON response from PayPay API (${response.status})`,
        { isTransient: response.status >= 500 || response.status === 429, cause: error },
      );
    }

    const resultCode = parsed.header?.resultCode;
    if (resultCode && resultCode !== 'S0000') {
      const backendCode = parsed.error?.backendResultCode;
      const message =
        parsed.error?.displayErrorResponse?.description ??
        parsed.header?.resultMessage ??
        `PayPay API error (${resultCode})`;

      if (resultCode === 'S0001') {
        throw new PayPayAuthError(message, {
          code: resultCode,
          backendCode,
          raw: parsed,
        });
      }

      throw new PayPayError(message, {
        code: resultCode,
        backendCode,
        raw: parsed,
        isTransient: resultCode === 'S5000' && response.status >= 500,
      });
    }

    return parsed;
  }

  private async requestPortalHtml(url: string): Promise<PayPayTransportResponse> {
    const response = await this.transport.request({
      method: 'GET',
      url,
      headers: this.buildPortalHtmlHeaders(url),
      timeoutMs: this.timeoutMs,
      redirect: 'manual',
    });
    this.captureResponseCookies(url, response.headers);

    if (this.enableWafSolver && this.isWafChallenge(response)) {
      const token = await this.awsWafSolver.solveFromHtml(
        response.body,
        'www.paypay.ne.jp',
        this.buildPortalWebViewUserAgent(),
      );
      if (token) {
        this.setCookieRecord({
          name: 'aws-waf-token',
          value: token,
          domain: '.paypay.ne.jp',
          path: '/',
        });
        const retried = await this.transport.request({
          method: 'GET',
          url,
          headers: this.buildPortalHtmlHeaders(url),
          timeoutMs: this.timeoutMs,
          redirect: 'manual',
        });
        this.captureResponseCookies(url, retried.headers);
        return retried;
      }
    }

    return response;
  }

  private async requestPortalJson<T = Record<string, unknown>>(
    method: 'GET' | 'POST',
    url: string,
    options: {
      referer: string;
      includeClientInfo?: boolean;
      jsonBody?: Record<string, unknown>;
    },
  ): Promise<PayPayApiResponse<T>> {
    const response = await this.transport.request({
      method,
      url,
      headers: this.buildPortalJsonHeaders(url, {
        referer: options.referer,
        includeClientInfo: options.includeClientInfo,
        isPost: method === 'POST',
      }),
      body: options.jsonBody !== undefined ? JSON.stringify(options.jsonBody) : undefined,
      timeoutMs: this.timeoutMs,
    });
    this.captureResponseCookies(url, response.headers);

    try {
      return JSON.parse(response.body) as PayPayApiResponse<T>;
    } catch (error) {
      throw new PayPayNetworkError(
        `Non-JSON response from PayPay portal (${response.status})`,
        { isTransient: response.status >= 500 || response.status === 429, cause: error },
      );
    }
  }

  private assertPortalSuccess(res: PayPayApiResponse<unknown>): void {
    const resultCode = res.header?.resultCode;
    if (resultCode && resultCode !== 'S0000') {
      throw new PayPayAuthError(
        res.header?.resultMessage ?? `PayPay login error (${resultCode})`,
        {
          code: resultCode,
          backendCode: res.error?.backendResultCode,
          raw: res,
        },
      );
    }
  }

  private isWafChallenge(response: PayPayTransportResponse): boolean {
    const wafHeader = response.headers['x-amzn-waf-action'];
    if (
      (typeof wafHeader === 'string' && wafHeader.toLowerCase() === 'challenge') ||
      (Array.isArray(wafHeader) && wafHeader.some((v) => v.toLowerCase() === 'challenge'))
    ) {
      return true;
    }
    return (
      (response.status === 202 || response.status === 405 || response.status === 403) &&
      response.body.includes('window.gokuProps')
    );
  }

  private captureResponseCookies(
    urlStr: string,
    headers: Record<string, string | string[]>,
  ): void {
    const rawSetCookie = headers['set-cookie'];
    if (!rawSetCookie) {
      return;
    }
    const list = Array.isArray(rawSetCookie) ? rawSetCookie : [rawSetCookie];
    const defaultHost = new URL(urlStr).hostname;

    for (const entry of list) {
      const parts = entry.split(';').map((p) => p.trim());
      const nameValue = parts[0];
      if (!nameValue) {
        continue;
      }
      const eqIdx = nameValue.indexOf('=');
      if (eqIdx <= 0) {
        continue;
      }
      const name = nameValue.slice(0, eqIdx).trim();
      const value = nameValue.slice(eqIdx + 1).trim();
      let domain = defaultHost;
      let cookiePath = '/';

      for (let i = 1; i < parts.length; i++) {
        const attr = parts[i];
        const attrEq = attr.indexOf('=');
        const attrName = (attrEq === -1 ? attr : attr.slice(0, attrEq)).toLowerCase();
        const attrVal = attrEq === -1 ? '' : attr.slice(attrEq + 1).trim();
        if (attrName === 'domain' && attrVal) {
          domain = attrVal.startsWith('.') ? attrVal : `.${attrVal}`;
        } else if (attrName === 'path' && attrVal) {
          cookiePath = attrVal;
        }
      }

      this.setCookieRecord({ name, value, domain, path: cookiePath });
    }
  }

  private setCookieRecord(cookie: PayPayCookieRecord): void {
    const key = `${cookie.domain}|${cookie.path}|${cookie.name}`;
    this.cookies.set(key, cookie);
  }

  private formatCookieHeader(hostname: string, reqPath: string): string {
    const matched: string[] = [];
    for (const cookie of this.cookies.values()) {
      const domainMatch = cookie.domain.startsWith('.')
        ? hostname === cookie.domain.slice(1) || hostname.endsWith(cookie.domain)
        : hostname === cookie.domain;
      if (!domainMatch) {
        continue;
      }
      if (!reqPath.startsWith(cookie.path)) {
        continue;
      }
      matched.push(`${cookie.name}=${cookie.value}`);
    }
    return matched.join('; ');
  }
}
