(function (global) {
  'use strict';

  const LEVELS = ['INFO', 'WARN', 'ERROR', 'DEBUG'];
  // Realistic production distribution: ~56% INFO, ~20% DEBUG, ~15% WARN, ~9% ERROR
  const LEVEL_WEIGHTS = [
    { level: 'INFO', threshold: 0.56 },
    { level: 'DEBUG', threshold: 0.76 },
    { level: 'WARN', threshold: 0.91 },
    { level: 'ERROR', threshold: 1.0 }
  ];

  const SERVICES = [
    'api-gateway',
    'auth-svc',
    'payments-core',
    'redis-cluster',
    'pg-replica',
    'ml-ranker',
    'edge-cdn',
    'worker-queue'
  ];

  const MESSAGES = {
    INFO: [
      'GET /api/v2/orders 200 OK latency=14ms region=ap-south-1',
      'POST /api/v2/checkout 201 Created cart_items=3 latency=42ms',
      'JWT session refreshed user_id=usr_88412 ttl=3600s',
      'Cache hit ratio steady at 98.4% shard=redis-03',
      'Worker batch committed rows=250 queue=email-dispatch',
      'Healthcheck passed upstream=pg-replica-02 lag=3ms',
      'TLS handshake completed cipher=TLS_AES_256_GCM_SHA384',
      'CDN edge purge completed keys=18 pop=maa-01',
      'Webhook delivered endpoint=/hooks/stripe attempt=1 status=200'
    ],
    DEBUG: [
      'SQL plan index_scan idx_orders_created_at cost=0.42..18.90',
      'Connection pool stats active=12 idle=28 waiting=0',
      'Feature flag evaluated key=fast_virtual_grid result=true',
      'Serialization complete payload_bytes=4820 format=json',
      'Rate limiter token bucket remaining=94/100 ip=10.24.8.19',
      'Span exported trace_sampler=head_based duration_us=640',
      'Payload sanitized input="<script>alert(\'xss\')</script>" status=escaped'
    ],
    WARN: [
      'Slow query detected table=audit_events duration=684ms threshold=500ms',
      'Upstream retry scheduled service=payments-core attempt=2 backoff=400ms',
      'Memory pressure warning heap_used=81.4% pod=ml-ranker-7f9b',
      'Replica lag spike detected node=pg-replica-03 lag=412ms',
      'Rate limit nearing cap client_id=cli_9021 usage=94%',
      'Deprecated header X-Legacy-Token received from 172.16.4.88',
      'Queue depth elevated queue=pdf-exports pending=1240'
    ],
    ERROR: [
      '502 Bad Gateway upstream=payments-core timeout=5000ms retry_exhausted',
      'Deadlock detected on relation=ledger_entries tx_aborted=true',
      'Redis cluster slot migration failed slot=12182 err=ECONNRESET',
      'Unhandled rejection TypeError: Cannot read properties of undefined',
      'OOMKilled container=ml-ranker-4c2a exit_code=137 restart_count=3',
      'Payment authorization declined code=card_velocity_exceeded',
      'XSS probe blocked payload="<img src=x onerror=alert(1)>" rule=WAF-941'
    ]
  };

  function pickLevel(r) {
    for (let i = 0; i < LEVEL_WEIGHTS.length; i++) {
      if (r < LEVEL_WEIGHTS[i].threshold) return LEVEL_WEIGHTS[i].level;
    }
    return 'INFO';
  }

  function formatTimestamp(ms) {
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const mmm = String(d.getMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${mmm}`;
  }

  function createLogGenerator(options = {}) {
    let nextId = 1;
    let seed = Number(options.seed) || 20261220;

    // Fast deterministic Mulberry32 PRNG (generates 50,000 logs in ~25ms)
    function rand() {
      seed |= 0;
      seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    function createEntry(tsMs) {
      const id = nextId++;
      const level = pickLevel(rand());
      const service = SERVICES[(rand() * SERVICES.length) | 0];
      const pool = MESSAGES[level];
      const baseMsg = pool[(rand() * pool.length) | 0];
      const traceHex = ((rand() * 0xFFFFFF) | 0).toString(16).padStart(6, '0');
      const latencyMs = level === 'ERROR'
        ? 450 + ((rand() * 4500) | 0)
        : level === 'WARN'
          ? 180 + ((rand() * 700) | 0)
          : 4 + ((rand() * 65) | 0);

      const message = `${baseMsg} trace=${traceHex}`;
      const ts = formatTimestamp(tsMs);

      return {
        id,
        timestampMs: tsMs,
        ts,
        level,
        service,
        latencyMs,
        traceId: `tr_${traceHex}`,
        message,
        // Pre-lowercased search haystack for fast zero-allocation keyword search
        searchText: `${ts} ${level} ${service} ${message}`.toLowerCase()
      };
    }

    function generateInitialBatch(count = 50000, nowMs = Date.now()) {
      const logs = new Array(count);
      // Spread initial 50,000 logs across the past ~35 minutes
      const spanMs = 35 * 60 * 1000;
      const startMs = nowMs - spanMs;
      const stepMs = spanMs / Math.max(1, count);
      for (let i = 0; i < count; i++) {
        logs[i] = createEntry(Math.floor(startMs + i * stepMs));
      }
      return logs;
    }

    function generateLiveBatch(count = 5, nowMs = Date.now()) {
      const batch = new Array(count);
      for (let i = 0; i < count; i++) {
        batch[i] = createEntry(nowMs + i * 2);
      }
      return batch;
    }

    return {
      generateInitialBatch,
      generateLiveBatch,
      createEntry
    };
  }

  const api = {
    LEVELS,
    SERVICES,
    formatTimestamp,
    createLogGenerator
  };

  global.LogStreamGenerator = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
