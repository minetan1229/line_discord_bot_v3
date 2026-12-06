import { createHash, scryptSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AwsWafSolver,
  checkWafDigest,
  PayPayAuthError,
  PayPayError,
  PayPayMobileClient,
  PayPayNetworkError,
  PayPayValidationError,
  solveWafChallenge,
  type IPayPayTransport,
  type PayPayTransportRequest,
  type PayPayTransportResponse,
} from '../../src/paypay/index.js';

type RouteHandler = (
  req: PayPayTransportRequest,
) => PayPayTransportResponse | Promise<PayPayTransportResponse>;

class MockPayPayTransport implements IPayPayTransport {
  readonly requests: PayPayTransportRequest[] = [];
  private readonly handlers: Array<{
    match: (req: PayPayTransportRequest) => boolean;
    handle: RouteHandler;
  }> = [];

  on(
    match: (req: PayPayTransportRequest) => boolean,
    handle: RouteHandler,
  ): this {
    this.handlers.push({ match, handle });
    return this;
  }

  async request(req: PayPayTransportRequest): Promise<PayPayTransportResponse> {
    this.requests.push(req);
    const matched = this.handlers.shift();
    if (!matched) {
      throw new Error(`Unexpected HTTP request: ${req.method} ${req.url}`);
    }
    if (!matched.match(req)) {
      throw new Error(`Request mismatch: got ${req.method} ${req.url}`);
    }
    return matched.handle(req);
  }
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string | string[]> = {},
): PayPayTransportResponse {
  return {
    status,
    headers,
    body: JSON.stringify(body),
  };
}

describe('PayPayMobileClient protocol', () => {
  it('completes 2FA login flow via login() and loginAcceptUrl() with WAF challenge and session export/import', async () => {
    const transport = new MockPayPayTransport();

    transport
      .on(
        (r) => r.method === 'POST' && r.url.includes('/bff/v2/oauth2/par'),
        (r) => {
          expect(r.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
          expect(String(r.body)).toContain('clientId=pay2-mobile-app-client');
          return jsonResponse({
            header: { resultCode: 'S0000', resultMessage: '' },
            payload: { requestUri: 'urn:paypay:par:123' },
          });
        },
      )
      .on(
        (r) => r.method === 'GET' && r.url.includes('/portal/api/v2/oauth2/authorize'),
        () => ({
          status: 202,
          headers: { 'x-amzn-waf-action': 'challenge' },
          body:
            '<script>window.gokuProps = {"key":"k1","iv":"iv1","context":"ctx1"};</script>' +
            '<script src="https://waf.example.awswaf.com/abc/challenge.js"></script>',
        }),
      )
      .on(
        (r) => r.method === 'GET' && r.url === 'https://waf.example.awswaf.com/abc/inputs?client=browser',
        () =>
          jsonResponse({
            challenge_type:
              'h7b0c470f0cfe3a80a9e26526ad185f484f6817d0832712a4a37a908786a6a67f',
            challenge: { input: 'seed-input' },
            difficulty: 4,
          }),
      )
      .on(
        (r) => r.method === 'POST' && r.url === 'https://waf.example.awswaf.com/abc/verify',
        () => jsonResponse({ token: 'waf-token-xyz' }),
      )
      .on(
        (r) => r.method === 'GET' && r.url.includes('/portal/api/v2/oauth2/authorize'),
        (r) => {
          expect(r.headers.Cookie).toContain('aws-waf-token=waf-token-xyz');
          return {
            status: 302,
            headers: {
              'set-cookie': 'JSESSIONID=sess-1; Domain=paypay.ne.jp; Path=/',
            },
            body: '',
          };
        },
      )
      .on(
        (r) => r.method === 'GET' && r.url.includes('/portal/oauth2/sign-in'),
        () => ({ status: 200, headers: {}, body: '<html>sign-in</html>' }),
      )
      .on(
        (r) => r.method === 'GET' && r.url.includes('/portal/api/v2/oauth2/par/check'),
        () => jsonResponse({ header: { resultCode: 'S0000' } }),
      )
      .on(
        (r) => r.method === 'POST' && r.url.includes('/portal/api/v2/oauth2/sign-in/password'),
        (r) => {
          const parsed = JSON.parse(String(r.body)) as {
            username: string;
            password: string;
          };
          expect(parsed.username).toBe('08012345678');
          expect(parsed.password).toBe('secret-pw');
          expect(r.headers.Cookie).toContain('JSESSIONID=sess-1');
          return jsonResponse({ header: { resultCode: 'S0000' }, payload: {} });
        },
      )
      .on(
        (r) =>
          r.method === 'POST' &&
          r.url.includes('/portal/api/v2/oauth2/extension/code-grant/update'),
        () => jsonResponse({ header: { resultCode: 'S0000' } }),
      )
      .on(
        (r) =>
          r.method === 'POST' &&
          r.url.includes('/portal/api/v2/oauth2/extension/code-grant/update'),
        (r) => {
          expect(String(r.body)).toContain('"flow":"OTL"');
          return jsonResponse({ header: { resultCode: 'S0000' } });
        },
      )
      .on(
        (r) =>
          r.method === 'POST' &&
          r.url.includes(
            '/portal/api/v2/oauth2/extension/code-grant/side-channel/next-action-polling',
          ),
        () => jsonResponse({ header: { resultCode: 'S0000' } }),
      )
      .on(
        (r) =>
          r.method === 'POST' &&
          r.url.includes('/portal/api/v2/oauth2/extension/sign-in/2fa/otl/verify'),
        (r) => {
          expect(JSON.parse(String(r.body))).toEqual({ code: 'OTL_XYZ' });
          return jsonResponse({ header: { resultCode: 'S0000' } });
        },
      )
      .on(
        (r) =>
          r.method === 'POST' &&
          r.url.includes('/portal/api/v2/oauth2/extension/code-grant/update'),
        (r) => {
          expect(String(r.body)).toContain('COMPLETE_OTL');
          return jsonResponse({
            header: { resultCode: 'S0000' },
            payload: {
              redirect_uri: 'paypay://oauth2/callback?code=AUTH_CODE_999&state=abc',
            },
          });
        },
      )
      .on(
        (r) => r.method === 'POST' && r.url.includes('/bff/v2/oauth2/token'),
        (r) => {
          expect(r.headers['Device-Lock-Type']).toBeUndefined();
          expect(String(r.body)).toContain('code=AUTH_CODE_999');
          return jsonResponse({
            header: { resultCode: 'S0000' },
            payload: {
              accessToken: 'acc-token-1',
              refreshToken: 'ref-token-1',
            },
          });
        },
      );

    const client = new PayPayMobileClient({
      transport,
      deviceUuid: '11111111-1111-4111-8111-111111111111',
      clientUuid: '22222222-2222-4222-8222-222222222222',
      registeredDevice: false,
    });

    const step1 = await client.login('080-1234-5678', 'secret-pw');
    expect(step1.status).toBe('requires_2fa');

    const exportedPending = client.exportSession();
    const restoredClient = new PayPayMobileClient({ transport });
    restoredClient.importSession(exportedPending);

    const step2 = await restoredClient.loginAcceptUrl(
      'https://www.paypay.ne.jp/portal/oauth2/l?id=OTL_XYZ',
    );
    expect(step2.status).toBe('logged_in');
    expect(step2.accessToken).toBe('acc-token-1');
    expect(step2.refreshToken).toBe('ref-token-1');

    const finalSession = restoredClient.exportSession();
    expect(finalSession.registeredDevice).toBe(true);
    expect(finalSession.accessToken).toBe('acc-token-1');
    expect(finalSession.cookies.some((c) => c.name === 'aws-waf-token')).toBe(true);
  });

  it('completes login immediately when deviceUuid is registered', async () => {
    const transport = new MockPayPayTransport();
    transport
      .on(
        (r) => r.url.includes('/bff/v2/oauth2/par'),
        () =>
          jsonResponse({
            header: { resultCode: 'S0000' },
            payload: { requestUri: 'urn:paypay:par:reg' },
          }),
      )
      .on(
        (r) => r.url.includes('/portal/api/v2/oauth2/authorize'),
        () => ({ status: 200, headers: {}, body: '' }),
      )
      .on(
        (r) => r.url.includes('/portal/oauth2/sign-in'),
        () => ({ status: 200, headers: {}, body: 'ok' }),
      )
      .on(
        (r) => r.url.includes('/portal/api/v2/oauth2/par/check'),
        () => jsonResponse({ header: { resultCode: 'S0000' } }),
      )
      .on(
        (r) => r.url.includes('/portal/api/v2/oauth2/sign-in/password'),
        () =>
          jsonResponse({
            header: { resultCode: 'S0000' },
            payload: {
              redirectUrl: 'paypay://oauth2/callback?code=FAST_CODE_777',
            },
          }),
      )
      .on(
        (r) => r.url.includes('/bff/v2/oauth2/token'),
        () =>
          jsonResponse({
            header: { resultCode: 'S0000' },
            payload: {
              accessToken: 'fast-acc',
              refreshToken: 'fast-ref',
            },
          }),
      );

    const client = new PayPayMobileClient({
      transport,
      deviceUuid: '33333333-3333-4333-8333-333333333333',
    });

    const result = await client.login('09011112222', 'pw');
    expect(result.status).toBe('logged_in');
    expect(result.accessToken).toBe('fast-acc');
  });

  it('retrieves balance, checks link, receives link with passcode, and creates link', async () => {
    const transport = new MockPayPayTransport();
    transport
      .on(
        (r) => r.method === 'GET' && r.url.includes('/bff/v1/getBalanceInfo'),
        (r) => {
          expect(r.headers.Authorization).toBe('Bearer valid-token');
          return jsonResponse({
            header: { resultCode: 'S0000' },
            payload: {
              walletDetail: {
                emoneyBalanceInfo: { balance: 1500 },
                prepaidBalanceInfo: { balance: 2500 },
                cashBackBalanceInfo: { balance: 300 },
              },
              walletSummary: {
                allTotalBalanceInfo: { balance: 4300 },
                usableBalanceInfoWithoutCashback: { balance: 4000 },
              },
              payPayBankInfo: { amount: 12000 },
            },
          });
        },
      )
      .on(
        (r) => r.method === 'GET' && r.url.includes('/bff/v2/getP2PLinkInfo'),
        (r) => {
          expect(r.url).toContain('verificationCode=LinkId_1');
          return jsonResponse({
            header: { resultCode: 'S0000' },
            payload: {
              orderStatus: 'PENDING',
              sender: {
                displayName: 'Taro',
                externalId: 'ext-1',
                photoUrl: 'https://img.example/a.png',
              },
              pendingP2PInfo: {
                orderId: 'p2p-order-1',
                amount: 500,
                isSetPasscode: true,
              },
              message: {
                messageId: 'msg-1',
                chatRoomId: 'room-1',
                data: {
                  status: 'PENDING',
                  subWalletSplit: {
                    senderPrepaidAmount: 500,
                    senderEmoneyAmount: 0,
                  },
                },
              },
            },
          });
        },
      )
      .on(
        (r) => r.method === 'GET' && r.url.includes('/bff/v2/getP2PLinkInfo'),
        () =>
          jsonResponse({
            header: { resultCode: 'S0000' },
            payload: {
              orderStatus: 'PENDING',
              sender: { displayName: 'Taro', externalId: 'ext-1', photoUrl: '' },
              pendingP2PInfo: {
                orderId: 'p2p-order-1',
                amount: 500,
                isSetPasscode: true,
              },
              message: {
                messageId: 'msg-1',
                chatRoomId: 'room-1',
                data: {
                  status: 'PENDING',
                  subWalletSplit: { senderPrepaidAmount: 500, senderEmoneyAmount: 0 },
                },
              },
            },
          }),
      )
      .on(
        (r) => r.method === 'POST' && r.url.includes('/bff/v2/acceptP2PSendMoneyLink'),
        (r) => {
          const body = JSON.parse(String(r.body)) as {
            orderId: string;
            verificationCode: string;
            passcode: string;
            senderMessageId: string;
            senderChannelUrl: string;
          };
          expect(body.orderId).toBe('p2p-order-1');
          expect(body.verificationCode).toBe('LinkId_1');
          expect(body.passcode).toBe('4602');
          expect(body.senderMessageId).toBe('msg-1');
          expect(body.senderChannelUrl).toBe('room-1');
          return jsonResponse({ header: { resultCode: 'S0000' }, payload: {} });
        },
      )
      .on(
        (r) => r.method === 'POST' && r.url.includes('/bff/v2/executeP2PSendMoneyLink'),
        (r) => {
          const body = JSON.parse(String(r.body)) as {
            amount: number;
            passcode?: string;
          };
          expect(body.amount).toBe(1000);
          expect(body.passcode).toBe('9999');
          return jsonResponse({
            header: { resultCode: 'S0000' },
            payload: {
              link: 'https://pay.paypay.ne.jp/CreatedLink_88',
              chatRoomId: 'room-88',
              orderId: 'order-88',
            },
          });
        },
      );

    const client = new PayPayMobileClient({
      transport,
      accessToken: 'valid-token',
    });

    const balance = await client.getBalance();
    expect(balance.money).toBe(1500);
    expect(balance.moneyLite).toBe(2500);
    expect(balance.allBalance).toBe(4300);
    expect(balance.usableBalance).toBe(4000);
    expect(balance.points).toBe(300);
    expect(balance.bankBalance).toBe(12000);

    const checked = await client.linkCheck('https://pay.paypay.ne.jp/LinkId_1');
    expect(checked.amount).toBe(500);
    expect(checked.hasPasscode).toBe(true);
    expect(checked.status).toBe('PENDING');

    const received = await client.linkReceive(
      'https://pay.paypay.ne.jp/LinkId_1',
      '4602',
    );
    expect(received.orderId).toBe('p2p-order-1');
    expect(received.amount).toBe(500);

    const created = await client.createLink(1000, '9999');
    expect(created.link).toBe('https://pay.paypay.ne.jp/CreatedLink_88');
    expect(created.linkId).toBe('CreatedLink_88');
    expect(created.orderId).toBe('order-88');
  });

  it('throws PayPayAuthError on S0001 and PayPayNetworkError on non-JSON body', async () => {
    const transport = new MockPayPayTransport();
    transport
      .on(
        (r) => r.url.includes('/bff/v1/getBalanceInfo'),
        () =>
          jsonResponse({
            header: {
              resultCode: 'S0001',
              resultMessage: 'Session refresh request because of AccessToken is revoked',
            },
          }),
      )
      .on(
        (r) => r.url.includes('/bff/v1/getBalanceInfo'),
        () => ({ status: 502, headers: {}, body: '<html>Bad Gateway</html>' }),
      );

    const client = new PayPayMobileClient({ transport, accessToken: 'expired' });
    await expect(client.getBalance()).rejects.toThrow(PayPayAuthError);
    await expect(client.getBalance()).rejects.toThrow(PayPayNetworkError);
  });

  it('validates passcode presence and link status on linkReceive', async () => {
    const transport = new MockPayPayTransport();
    transport
      .on(
        (r) => r.url.includes('/bff/v2/getP2PLinkInfo'),
        () =>
          jsonResponse({
            header: { resultCode: 'S0000' },
            payload: {
              orderStatus: 'COMPLETED',
              pendingP2PInfo: { orderId: 'o1', amount: 100, isSetPasscode: false },
              message: { messageId: 'm1', chatRoomId: 'c1', data: { status: 'COMPLETED' } },
            },
          }),
      )
      .on(
        (r) => r.url.includes('/bff/v2/getP2PLinkInfo'),
        () =>
          jsonResponse({
            header: { resultCode: 'S0000' },
            payload: {
              orderStatus: 'PENDING',
              pendingP2PInfo: { orderId: 'o2', amount: 100, isSetPasscode: true },
              message: { messageId: 'm2', chatRoomId: 'c2', data: { status: 'PENDING' } },
            },
          }),
      );

    const client = new PayPayMobileClient({ transport, accessToken: 'tok' });
    await expect(client.linkReceive('Id1')).rejects.toThrow(PayPayError);
    await expect(client.linkReceive('Id2')).rejects.toThrow(PayPayValidationError);
  });

  it('solves HashPoW, Scrypt, and NetworkBandwidth mp_verify AWS WAF challenges', async () => {
    const powNonce = solveWafChallenge(
      'h7b0c470f0cfe3a80a9e26526ad185f484f6817d0832712a4a37a908786a6a67f',
      'in',
      'CS',
      4,
    );
    const powDigest = createHash('sha256').update(`inCS${powNonce}`, 'utf8').digest();
    expect(checkWafDigest(powDigest, 4)).toBe(true);

    const scryptNonce = solveWafChallenge(
      'h72f957df656e80ba55f5d8ce2e8c7ccb59687dba3bfb273d54b08a261b2f3002',
      'in',
      'CS',
      4,
    );
    const scryptDigest = scryptSync(`inCS${scryptNonce}`, 'CS', 16, {
      N: 128,
      r: 8,
      p: 1,
    });
    expect(checkWafDigest(scryptDigest, 4)).toBe(true);

    const transport = new MockPayPayTransport();
    transport
      .on(
        (r) => r.url === 'https://waf.test.awswaf.com/ep/inputs?client=browser',
        () =>
          jsonResponse({
            challenge_type:
              'ha9faaffd31b4d5ede2a2e19d2d7fd525f66fee61911511960dcbb52d3c48ce25',
            challenge: { input: 'bw-input' },
            difficulty: 1,
          }),
      )
      .on(
        (r) => r.method === 'POST' && r.url === 'https://waf.test.awswaf.com/ep/mp_verify',
        (r) => {
          expect(r.headers['content-type']).toContain('multipart/form-data; boundary=');
          expect(String(r.body)).toContain('name="solution_data"');
          expect(String(r.body)).toContain('name="solution_metadata"');
          return jsonResponse({ token: 'mp-token-ok' });
        },
      );

    const solver = new AwsWafSolver(transport);
    const token = await solver.solveFromHtml(
      '<script>window.gokuProps = {"k":"v"};</script>' +
        '<script src="https://waf.test.awswaf.com/ep/challenge.js"></script>',
      'www.paypay.ne.jp',
      'TestUA/1.0',
    );
    expect(token).toBe('mp-token-ok');
  });
});
