import { describe, expect, it } from 'vitest';
import {
  FIVESIM_COUNTRY,
  FivesimBalanceError,
  FivesimClient,
  FivesimError,
  FivesimNoPhonesError,
  extractSmsCode,
  type FivesimTransportRequest,
  type FivesimTransportResponse,
  type IFivesimTransport,
} from '../../src/fivesim/index.js';

class MockFivesimTransport implements IFivesimTransport {
  readonly requests: FivesimTransportRequest[] = [];
  private readonly responder: (req: FivesimTransportRequest) => FivesimTransportResponse;

  constructor(responder: (req: FivesimTransportRequest) => FivesimTransportResponse) {
    this.responder = responder;
  }

  async request(req: FivesimTransportRequest): Promise<FivesimTransportResponse> {
    this.requests.push(req);
    return this.responder(req);
  }
}

describe('FivesimClient', () => {
  it('enforces hongkong on stock/price and buy endpoints with configurable operator', async () => {
    const transport = new MockFivesimTransport((req) => {
      if (req.url.includes('/guest/prices')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            hongkong: {
              virtual21: {
                line: { cost: 14.5, count: 12, rate: 98 },
              },
              virtual4: {
                line: { cost: 18, count: 5, rate: 80 },
              },
            },
          }),
        };
      }
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          id: 9001,
          phone: '+85291234567',
          operator: 'virtual21',
          product: 'line',
          price: 14.5,
          status: 'PENDING',
          expires: '2026-12-07T01:20:00Z',
          sms: [],
          created_at: '2026-12-07T01:00:00Z',
          country: 'hongkong',
        }),
      };
    });

    const client = new FivesimClient({
      apiKey: 'test-5sim-key',
      transport,
    });

    const statusAll = await client.getHongKongStatus();
    expect(statusAll.country).toBe(FIVESIM_COUNTRY);
    expect(statusAll.operator).toBe('any');
    expect(statusAll.totalCount).toBe(17);
    expect(statusAll.minCost).toBe(14.5);
    expect(statusAll.maxCost).toBe(18);
    expect(transport.requests[0].url).toBe(
      'https://5sim.net/v1/guest/prices?country=hongkong&product=line',
    );
    expect(transport.requests[0].headers.authorization).toBeUndefined();

    const statusFiltered = await client.getHongKongStatus('virtual21');
    expect(statusFiltered.totalCount).toBe(12);
    expect(statusFiltered.operators).toHaveLength(1);
    expect(statusFiltered.operators[0].operator).toBe('virtual21');

    const boughtDefault = await client.buyActivationNumber();
    expect(boughtDefault.id).toBe(9001);
    expect(boughtDefault.country).toBe('hongkong');
    expect(transport.requests[2].url).toBe(
      'https://5sim.net/v1/user/buy/activation/hongkong/any/line',
    );
    expect(transport.requests[2].headers.authorization).toBe('Bearer test-5sim-key');

    await client.buyActivationNumber('virtual21', 'line');
    expect(transport.requests[3].url).toBe(
      'https://5sim.net/v1/user/buy/activation/hongkong/virtual21/line',
    );
  });

  it('supports getBalance, checkOrder, finishOrder, cancelOrder, and banOrder', async () => {
    const transport = new MockFivesimTransport((req) => {
      if (req.url.endsWith('/user/profile')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            id: 42,
            email: 'ops@example.com',
            balance: 250.5,
            frozen_balance: 15,
            rating: 99,
          }),
        };
      }
      if (req.url.endsWith('/user/check/101')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            id: 101,
            phone: '+85291234567',
            operator: 'virtual21',
            product: 'line',
            price: 15,
            status: 'RECEIVED',
            expires: '',
            sms: [
              {
                id: 1,
                created_at: '2026-12-07T01:01:00Z',
                date: '2026-12-07T01:01:00Z',
                sender: 'LINE',
                text: 'LINE verification code: 654321',
                code: '',
              },
            ],
            created_at: '2026-12-07T01:00:00Z',
            country: 'hongkong',
          }),
        };
      }
      const action = req.url.includes('/finish/')
        ? 'FINISHED'
        : req.url.includes('/cancel/')
          ? 'CANCELED'
          : 'BANNED';
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          id: 101,
          phone: '+85291234567',
          operator: 'virtual21',
          product: 'line',
          price: 15,
          status: action,
          expires: '',
          sms: [],
          created_at: '2026-12-07T01:00:00Z',
          country: 'hongkong',
        }),
      };
    });

    const client = new FivesimClient({ apiKey: 'key-123', transport });

    const balance = await client.getBalance();
    expect(balance).toMatchObject({
      id: 42,
      email: 'ops@example.com',
      balance: 250.5,
      frozenBalance: 15,
      rating: 99,
    });

    const checked = await client.checkOrder(101);
    expect(checked.status).toBe('RECEIVED');
    expect(extractSmsCode(checked)).toBe('654321');

    expect((await client.finishOrder(101)).status).toBe('FINISHED');
    expect((await client.cancelOrder(101)).status).toBe('CANCELED');
    expect((await client.banOrder(101)).status).toBe('BANNED');
  });

  it('classifies 5sim text and JSON error responses', async () => {
    const noPhonesTransport = new MockFivesimTransport(() => ({
      status: 200,
      headers: {},
      body: 'no free phones',
    }));
    const noPhonesClient = new FivesimClient({ apiKey: 'k', transport: noPhonesTransport });
    await expect(noPhonesClient.buyActivationNumber()).rejects.toBeInstanceOf(FivesimNoPhonesError);

    const lowBalanceTransport = new MockFivesimTransport(() => ({
      status: 400,
      headers: {},
      body: 'not enough user balance',
    }));
    const lowBalanceClient = new FivesimClient({ apiKey: 'k', transport: lowBalanceTransport });
    await expect(lowBalanceClient.buyActivationNumber()).rejects.toBeInstanceOf(
      FivesimBalanceError,
    );

    const missingKeyClient = new FivesimClient({
      transport: new MockFivesimTransport(() => ({ status: 200, headers: {}, body: '{}' })),
    });
    await expect(missingKeyClient.getBalance()).rejects.toBeInstanceOf(FivesimError);
  });
});
