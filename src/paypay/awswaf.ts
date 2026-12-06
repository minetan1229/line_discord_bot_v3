import {
  createCipheriv,
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  scryptSync,
} from 'node:crypto';
import {
  PayPayWafError,
  type IAwsWafSolver,
  type IPayPayTransport,
} from './types.js';

const WAF_HASH_POW_TYPE =
  'h7b0c470f0cfe3a80a9e26526ad185f484f6817d0832712a4a37a908786a6a67f';
const WAF_SCRYPT_TYPE =
  'h72f957df656e80ba55f5d8ce2e8c7ccb59687dba3bfb273d54b08a261b2f3002';
const WAF_MP_VERIFY_TYPE =
  'ha9faaffd31b4d5ede2a2e19d2d7fd525f66fee61911511960dcbb52d3c48ce25';

const WAF_FP_AES_KEY = Buffer.from(
  '6f71a512b1e035eaab53d8be73120d3fb68a0ca346b9560aab3e5cdf753d5e98',
  'hex',
);

const BANDWIDTH_SIZES: Record<number, number> = {
  1: 1024,
  2: 10 * 1024,
  3: 100 * 1024,
  4: 1024 * 1024,
  5: 10 * 1024 * 1024,
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32Hex(buf: Uint8Array): string {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

export function checkWafDigest(digest: Uint8Array, difficulty: number): boolean {
  const full = Math.floor(difficulty / 8);
  const rem = difficulty % 8;
  if (digest.length < full + (rem > 0 ? 1 : 0)) {
    return false;
  }
  for (let i = 0; i < full; i++) {
    if (digest[i] !== 0) {
      return false;
    }
  }
  if (rem > 0 && (digest[full] >> (8 - rem)) !== 0) {
    return false;
  }
  return true;
}

export function solveWafChallenge(
  challengeType: string,
  challengeInput: string,
  checksum: string,
  difficulty: number,
  maxIterations = 10_000_000,
): string {
  if (challengeType === WAF_HASH_POW_TYPE) {
    const prefix = `${challengeInput}${checksum}`;
    for (let nonce = 0; nonce < maxIterations; nonce++) {
      const digest = createHash('sha256')
        .update(`${prefix}${nonce}`, 'utf8')
        .digest();
      if (checkWafDigest(digest, difficulty)) {
        return String(nonce);
      }
    }
    throw new PayPayWafError('Exceeded max iterations solving HashPoW challenge');
  }

  if (challengeType === WAF_SCRYPT_TYPE) {
    const prefix = `${challengeInput}${checksum}`;
    for (let nonce = 0; nonce < maxIterations; nonce++) {
      const derived = scryptSync(`${prefix}${nonce}`, checksum, 16, {
        N: 128,
        r: 8,
        p: 1,
      });
      if (checkWafDigest(derived, difficulty)) {
        return String(nonce);
      }
    }
    throw new PayPayWafError('Exceeded max iterations solving Scrypt challenge');
  }

  if (challengeType === WAF_MP_VERIFY_TYPE) {
    const size = BANDWIDTH_SIZES[difficulty] ?? 1024;
    return Buffer.alloc(size).toString('base64');
  }

  throw new PayPayWafError(`Unsupported AWS WAF challenge type: ${challengeType}`);
}

export function extractAwsWafChallengeParams(html: string): {
  gokuProps: Record<string, unknown>;
  endpointHost: string;
} | null {
  const marker = 'window.gokuProps = ';
  const start = html.indexOf(marker);
  if (start === -1) {
    return null;
  }
  const propStart = start + marker.length;
  const end = html.indexOf(';', propStart);
  if (end === -1) {
    return null;
  }

  let gokuProps: Record<string, unknown>;
  try {
    gokuProps = JSON.parse(html.slice(propStart, end)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const challengeIdx = html.indexOf('/challenge.js');
  if (challengeIdx === -1) {
    return null;
  }
  const srcMarker = 'src="https://';
  const srcIdx = html.lastIndexOf(srcMarker, challengeIdx);
  if (srcIdx === -1) {
    return null;
  }
  const endpointBase = html.slice(srcIdx + srcMarker.length, challengeIdx);
  if (!endpointBase || endpointBase.includes('"') || endpointBase.includes("'")) {
    return null;
  }
  try {
    const parsedUrl = new URL(`https://${endpointBase}`);
    if (!parsedUrl.hostname) {
      return null;
    }
  } catch {
    return null;
  }

  return { gokuProps, endpointHost: endpointBase };
}

function buildEncryptedFingerprint(userAgent: string): {
  checksum: string;
  encrypted: string;
} {
  const now = Date.now();
  const bins = Array.from({ length: 256 }, () => randomInt(0, 40));
  bins[0] = randomInt(14473, 16573);
  bins[255] = randomInt(14473, 16573);

  const extensions =
    'ANGLE_instanced_arrays;EXT_blend_minmax;EXT_clip_control;EXT_color_buffer_half_float;EXT_depth_clamp;EXT_disjoint_timer_query;EXT_float_blend;EXT_frag_depth;EXT_color_buffer_float;EXT_disjoint_timer_query_webgl2;EXT_texture_filter_anisotropic;WEBGL_color_buffer_float;WEBGL_compressed_texture_s3tc;WEBGL_compressed_texture_s3tc_srgb;WEBGL_debug_renderer_info;WEBGL_debug_shaders;WEBGL_lose_context;OES_element_index_uint;OES_standard_derivatives;OES_texture_float;OES_texture_float_linear;OES_texture_half_float;OES_texture_half_float_linear;OES_vertex_array_object;WEBGL_depth_texture;WEBGL_draw_buffers';

  const fp = {
    metrics: {
      fp2: 1,
      browser: 0,
      capabilities: 1,
      gpu: 7,
      dnt: 0,
      math: 0,
      screen: 0,
      navigator: 0,
      auto: 1,
      stealth: 0,
      subtle: 0,
      canvas: 5,
      formdetector: 1,
      be: 0,
    },
    start: now,
    flashVersion: null,
    plugins: [
      { name: 'PDF Viewer', str: 'PDF Viewer ' },
      { name: 'Chrome PDF Viewer', str: 'Chrome PDF Viewer ' },
      { name: 'Chromium PDF Viewer', str: 'Chromium PDF Viewer ' },
      { name: 'Microsoft Edge PDF Viewer', str: 'Microsoft Edge PDF Viewer ' },
      { name: 'WebKit built-in PDF', str: 'WebKit built-in PDF ' },
    ],
    dupedPlugins:
      'PDF Viewer Chrome PDF Viewer Chromium PDF Viewer Microsoft Edge PDF Viewer WebKit built-in PDF ||1920-1080-1032-24-*-*-*',
    screenInfo: '1920-1080-1032-24-*-*-*',
    referrer: '',
    userAgent,
    location: '',
    webDriver: false,
    capabilities: {
      css: {
        textShadow: 1,
        WebkitTextStroke: 1,
        boxShadow: 1,
        borderRadius: 1,
        borderImage: 1,
        opacity: 1,
        transform: 1,
        transition: 1,
      },
      js: {
        audio: true,
        geolocation: randomInt(0, 2) === 1,
        localStorage: 'supported',
        touch: false,
        video: true,
        webWorker: randomInt(0, 2) === 1,
      },
      elapsed: 1,
    },
    gpu: {
      vendor: 'Google Inc. (Apple)',
      model: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)',
      extensions: extensions.split(';'),
    },
    dnt: null,
    math: {
      tan: '-1.4214488238747245',
      sin: '0.8178819121159085',
      cos: '-0.5753861119575491',
    },
    automation: {
      wd: { properties: { document: [], window: [], navigator: [] } },
      phantom: { properties: { window: [] } },
    },
    stealth: { t1: 0, t2: 0, i: 1, mte: 0, mtd: false },
    crypto: {
      crypto: 1,
      subtle: 1,
      encrypt: true,
      decrypt: true,
      wrapKey: true,
      unwrapKey: true,
      sign: true,
      verify: true,
      digest: true,
      deriveBits: true,
      deriveKey: true,
      getRandomValues: true,
      randomUUID: true,
    },
    canvas: {
      hash: randomInt(645172295, 735192295),
      emailHash: null,
      histogramBins: bins,
    },
    formDetected: false,
    numForms: 0,
    numFormElements: 0,
    be: { si: false },
    end: now + 1,
    errors: [],
    version: '2.4.0',
    id: randomUUID(),
  };

  const payloadBytes = Buffer.from(JSON.stringify(fp), 'utf8');
  const checksum = computeCrc32Hex(payloadBytes);
  const plaintext = Buffer.concat([Buffer.from(`${checksum}#`, 'ascii'), payloadBytes]);

  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', WAF_FP_AES_KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    checksum,
    encrypted: `${iv.toString('base64')}::${tag.toString('hex')}::${ciphertext.toString('hex')}`,
  };
}

interface WafInputsResponse {
  challenge_type: string;
  challenge: {
    input: string;
    [key: string]: unknown;
  };
  difficulty: number;
}

export class AwsWafSolver implements IAwsWafSolver {
  constructor(private readonly transport: IPayPayTransport) {}

  async solveFromHtml(
    html: string,
    domain: string,
    userAgent: string,
  ): Promise<string | null> {
    const params = extractAwsWafChallengeParams(html);
    if (!params) {
      return null;
    }

    const baseHeaders: Record<string, string> = {
      accept: '*/*',
      'accept-language': 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7',
      origin: `https://${domain}`,
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      'user-agent': userAgent,
    };

    const inputsRes = await this.transport.request({
      method: 'GET',
      url: `https://${params.endpointHost}/inputs?client=browser`,
      headers: baseHeaders,
    });
    if (inputsRes.status >= 400) {
      throw new PayPayWafError(`Failed to fetch AWS WAF inputs (${inputsRes.status})`);
    }

    let inputs: WafInputsResponse;
    try {
      inputs = JSON.parse(inputsRes.body) as WafInputsResponse;
    } catch (error) {
      throw new PayPayWafError('Invalid JSON from AWS WAF /inputs', { cause: error });
    }

    const { checksum, encrypted } = buildEncryptedFingerprint(userAgent);
    const solution = solveWafChallenge(
      inputs.challenge_type,
      inputs.challenge.input,
      checksum,
      inputs.difficulty,
    );

    const payload = {
      challenge: inputs.challenge,
      checksum,
      solution,
      signals: [{ name: 'Zoey', value: { Present: encrypted } }],
      existing_token: null,
      client: 'Browser',
      domain,
      metrics: [
        { name: '2', value: Math.random(), unit: '2' },
        { name: '100', value: 0, unit: '2' },
        { name: '101', value: 0, unit: '2' },
        { name: '102', value: 0, unit: '2' },
        { name: '103', value: 8, unit: '2' },
        { name: '104', value: 0, unit: '2' },
        { name: '105', value: 0, unit: '2' },
        { name: '106', value: 0, unit: '2' },
        { name: '107', value: 0, unit: '2' },
        { name: '108', value: 1, unit: '2' },
        { name: 'undefined', value: 0, unit: '2' },
        { name: '110', value: 0, unit: '2' },
        { name: '111', value: 2, unit: '2' },
        { name: '112', value: 0, unit: '2' },
        { name: 'undefined', value: 0, unit: '2' },
        { name: '3', value: 4, unit: '2' },
        { name: '7', value: 0, unit: '4' },
        { name: '1', value: 10 + Math.random() * 10, unit: '2' },
        { name: '4', value: 36.5, unit: '2' },
        { name: '5', value: Math.random(), unit: '2' },
        { name: '6', value: 50 + Math.random() * 10, unit: '2' },
        { name: '0', value: 130 + Math.random() * 10, unit: '2' },
        { name: '8', value: 1, unit: '4' },
      ],
      goku_props: params.gokuProps,
    };

    if (inputs.challenge_type === WAF_MP_VERIFY_TYPE) {
      const boundary = `----PayPayWafBoundary${randomBytes(12).toString('hex')}`;
      const metadata = JSON.stringify({ ...payload, solution: null });
      const multipartBody =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="solution_data"\r\n\r\n${solution}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="solution_metadata"\r\n\r\n${metadata}\r\n` +
        `--${boundary}--\r\n`;

      const verifyRes = await this.transport.request({
        method: 'POST',
        url: `https://${params.endpointHost}/mp_verify`,
        headers: {
          ...baseHeaders,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body: multipartBody,
      });
      return this.parseVerifyToken(verifyRes.status, verifyRes.body);
    }

    const verifyRes = await this.transport.request({
      method: 'POST',
      url: `https://${params.endpointHost}/verify`,
      headers: {
        ...baseHeaders,
        'content-type': 'text/plain;charset=UTF-8',
      },
      body: JSON.stringify(payload),
    });
    return this.parseVerifyToken(verifyRes.status, verifyRes.body);
  }

  private parseVerifyToken(status: number, body: string): string | null {
    if (status !== 200) {
      throw new PayPayWafError(`AWS WAF verify failed with status ${status}`);
    }
    try {
      const parsed = JSON.parse(body) as { token?: string };
      return typeof parsed.token === 'string' && parsed.token.length > 0
        ? parsed.token
        : null;
    } catch (error) {
      throw new PayPayWafError('Invalid JSON from AWS WAF verify response', {
        cause: error,
      });
    }
  }
}
