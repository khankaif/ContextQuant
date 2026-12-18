// Use-case bench: synthetic tool results shaped like real APIs, through the proxy's default path.
//   bun bench/usecases.ts            markdown table + details; outputs in bench/out/usecases/
// Every fixture is SYNTHETIC: field names and nesting follow each API's documented response, values are
// made up and seeded (same output every run). Token counts only (o200k); no agent accuracy is measured.
// For each fixture, `key` lists the fields a person in that role obviously needs; the bench checks in
// code that every shown row that has the field in the raw data still has it (or it was printed once
// as "same in every record").
import { mkdirSync, writeFileSync } from "node:fs";
import { ResponseStore, shapeToolText, type ToolPolicy } from "../src/proxy.ts";
import { shape } from "../src/shape.ts";
import { o200k } from "../src/tokens.ts";

type J = any;
export interface Fixture {
  name: string;
  role: string;
  /** The API and doc whose response shape the fixture follows. */
  like: string;
  /** What the person asks the agent. */
  asks: string;
  tool: string;
  text: string;
  /** The records shape() is expected to find, to check key fields row by row. */
  records: (root: J) => J[];
  key: string[];
  /** Text that must appear somewhere in the output (column names for positional rows). */
  mustContain?: string[];
  /** Per-tool config to re-measure with when the default misses something. */
  config?: ToolPolicy;
}

const BASE = Date.UTC(2026, 10, 12, 9, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

// Small seeded PRNG, so the same seed gives byte-identical fixtures.
function mulberry32(a: number) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gen(seed: number) {
  const r = mulberry32(seed);
  const int = (a: number, b: number) => a + Math.floor(r() * (b - a + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const chars = (set: string, n: number) => Array.from({ length: n }, () => set[Math.floor(r() * set.length)]).join("");
  const hex = (n: number) => chars("0123456789abcdef", n);
  const b62 = (n: number) => chars("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", n);
  const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${pick(["8", "9", "a", "b"])}${hex(3)}-${hex(12)}`;
  return { r, int, pick, hex, b62, uuid, digits: (n: number) => chars("0123456789", n) };
}

const JAVA_FRAMES = [
  "com.acme.checkout.payment.PaymentService.authorize(PaymentService.java:142)",
  "com.acme.checkout.payment.StripeGateway.charge(StripeGateway.java:88)",
  "com.acme.checkout.api.CheckoutController.submit(CheckoutController.java:61)",
  "org.springframework.web.servlet.FrameworkServlet.service(FrameworkServlet.java:883)",
  "org.springframework.web.method.support.InvocableHandlerMethod.doInvoke(InvocableHandlerMethod.java:205)",
  "org.springframework.web.servlet.DispatcherServlet.doDispatch(DispatcherServlet.java:1089)",
  "org.apache.catalina.core.ApplicationFilterChain.doFilter(ApplicationFilterChain.java:166)",
  "org.apache.tomcat.util.net.NioEndpoint$SocketProcessor.doRun(NioEndpoint.java:1791)",
  "java.base/java.util.concurrent.ThreadPoolExecutor.runWorker(ThreadPoolExecutor.java:1144)",
  "okhttp3.internal.connection.RealCall.execute(RealCall.kt:154)",
  "io.github.resilience4j.retry.Retry.lambda$decorateCheckedSupplier$3(Retry.java:212)",
];
const javaTrace = (g: ReturnType<typeof gen>, type: string, msg: string) =>
  [`${type}: ${msg}`, ...Array.from({ length: g.int(25, 45) }, () => `\tat ${g.pick(JAVA_FRAMES)}`),
    "Caused by: java.net.SocketTimeoutException: Read timed out", ...Array.from({ length: g.int(8, 14) }, () => `\tat ${g.pick(JAVA_FRAMES)}`)].join("\n");

// 1a. Elasticsearch _search over ecs-logging output (dotted keys in _source, as the ECS loggers write them).
function esLogs(): Fixture {
  const g = gen(101);
  const services = ["checkout", "cart", "inventory"];
  const ok = ["Payment authorized order_id=%d amount=%d.99 currency=USD", "GET /api/cart/%d 200 in %dms", "Cache miss for key cart:%d, loading from db",
    "Reserved %d items for order_id=%d", "Retrying call to inventory-service (attempt %d/3)"];
  const errs: [string, string][] = [["java.lang.IllegalStateException", "Payment provider timeout after 30000ms order_id=%d"],
    ["org.springframework.dao.DataIntegrityViolationException", "duplicate key value violates unique constraint \"orders_pkey\" order_id=%d"]];
  const fill = (s: string) => s.replace(/%d/g, () => String(g.int(2, 98_000)));
  const hits = Array.from({ length: 50 }, (_, i) => {
    const t = BASE + i * 7_000 + g.int(0, 6_000);
    const service = g.pick(services);
    const err = g.r() < 0.25 ? g.pick(errs) : undefined;
    const message = err ? fill(err[1]) : fill(g.pick(ok));
    const src: J = {
      "@timestamp": iso(t), "log.level": err ? "ERROR" : g.pick(["INFO", "INFO", "INFO", "WARN"]), message, "ecs.version": "1.6.0",
      "service.name": service, "service.version": "2.14.3", "service.environment": "production", "event.dataset": `${service}.log`,
      "host.hostname": `ip-10-0-${g.int(1, 9)}-${g.int(10, 250)}.ec2.internal`, "process.pid": 7, "process.thread.name": `http-nio-8080-exec-${g.int(1, 20)}`,
      "log.logger": `com.acme.${service}.${g.pick(["api.Controller", "payment.PaymentService", "repo.OrderRepository"])}`,
      "trace.id": g.hex(32), "transaction.id": g.hex(16),
    };
    if (err) Object.assign(src, { "error.type": err[0], "error.message": message, "error.stack_trace": javaTrace(g, err[0], message) });
    return { _index: `.ds-logs-${service}-default-2026.11.12-000041`, _id: g.b62(20), _score: null, _source: src, sort: [t, i] };
  });
  return {
    name: "es-logs", role: "Backend developer", like: "Elasticsearch `_search` response (hits.hits[]._source), ecs-logging fields",
    asks: "What errors did checkout log in the last hour, and why?", tool: "es_search",
    text: JSON.stringify({ took: 37, timed_out: false, _shards: { total: 3, successful: 3, skipped: 0, failed: 0 },
      hits: { total: { value: 1342, relation: "eq" }, max_score: null, hits } }),
    records: (j) => j.hits.hits,
    key: ["_source.@timestamp", "_source.log.level", "_source.service.name", "_source.message", "_source.error.type", "_source.error.stack_trace", "_source.trace.id"],
    config: { fields: ["_source.@timestamp", "_source.log.level", "_source.service.name", "_source.message", "_source.error.type", "_source.error.stack_trace", "_source.trace.id"] },
  };
}

// 1b. CloudWatch Logs FilterLogEvents for a Lambda that logs JSON (Powertools style): the log line is a JSON string in `message`.
function cloudwatchLogs(): Fixture {
  const g = gen(102);
  const streams = Array.from({ length: 3 }, () => `2026/11/12/[$LATEST]${g.hex(32)}`);
  const events = Array.from({ length: 100 }, (_, i) => {
    const t = BASE + i * 2_500;
    const req = g.uuid();
    const kind = g.r();
    let message: string;
    if (kind < 0.15) message = `REPORT RequestId: ${req}\tDuration: ${g.int(8, 900)}.${g.int(10, 99)} ms\tBilled Duration: ${g.int(9, 901)} ms\tMemory Size: 512 MB\tMax Memory Used: ${g.int(80, 140)} MB\t\n`;
    else {
      const error = kind > 0.8;
      const line: J = {
        level: error ? "ERROR" : "INFO", location: `handler:${g.int(20, 140)}`,
        message: error ? `Failed to load order ${g.int(1000, 99999)}` : g.pick(["Order created", "Fetched order", "Published OrderCreated event", "Validated payload"]),
        timestamp: iso(t), service: "orders-api", cold_start: i === 0, function_name: "orders-api-prod-handler", function_memory_size: "512",
        function_arn: "arn:aws:lambda:us-east-1:123456789012:function:orders-api-prod-handler", function_request_id: req,
        xray_trace_id: `1-${g.hex(8)}-${g.hex(24)}`,
      };
      if (error) Object.assign(line, { exception_name: "KeyError", exception: `Traceback (most recent call last):\n  File "/var/task/app/handlers/orders.py", line 88, in handler\n    order = repo.get(event["pathParameters"]["id"])\n  File "/var/task/app/repo.py", line 41, in get\n    return self._table.get_item(Key={"pk": key})["Item"]\nKeyError: 'Item'` });
      message = `${JSON.stringify(line)}\n`;
    }
    return { logStreamName: g.pick(streams), timestamp: t, message, ingestionTime: t + g.int(100, 900), eventId: g.digits(56) };
  });
  return {
    name: "cloudwatch-logs", role: "Backend developer", like: "CloudWatch Logs `FilterLogEvents` response, JSON log lines",
    asks: "Why is the orders Lambda failing?", tool: "filter_log_events",
    text: JSON.stringify({ events, searchedLogStreams: streams.map((s) => ({ logStreamName: s, searchedCompletely: true })), nextToken: `Bxkq${g.b62(120)}` }),
    records: (j) => j.events, key: ["timestamp", "message"],
    config: { fields: ["timestamp", "message"] },
  };
}

// 1c. Loki query_range, raw HTTP API: one record per label set (stream), log lines as [ns-timestamp, line] pairs.
function lokiStreams(): Fixture {
  const g = gen(103);
  const result = ["error", "warn", "info", "debug"].map((level) => ({
    stream: { app: "checkout", namespace: "prod", container: "app", job: "prod/checkout", level, pod: `checkout-7d9f8c6b5-${g.b62(5).toLowerCase()}`,
      filename: "/var/log/pods/prod_checkout/app/0.log" },
    values: Array.from({ length: 75 }, (_, i) => [`${BigInt(BASE + i * 20_000) * 1_000_000n + BigInt(g.int(0, 999_999))}`,
      `ts=${iso(BASE + i * 20_000)} level=${level} caller=${g.pick(["payment.go:142", "cart.go:77", "http.go:203"])} msg="${g.pick(["charge failed", "request done", "cache miss", "retrying"])}" order_id=${g.int(1000, 99999)} duration_ms=${g.int(2, 3000)} trace_id=${g.hex(32)}`]),
  }));
  const stats = { summary: { bytesProcessedPerSecond: 81234567, linesProcessedPerSecond: 412345, totalBytesProcessed: 9876543, totalLinesProcessed: 51234,
    execTime: 0.121, queueTime: 0.0012, subqueries: 1, totalEntriesReturned: 300, splits: 4, shards: 16 },
    querier: { store: { totalChunksRef: 112, totalChunksDownloaded: 112, chunksDownloadTime: 0.03 } }, ingester: { totalReached: 3, totalChunksMatched: 18, totalBatches: 6, totalLinesSent: 300 } };
  return {
    name: "loki-streams", role: "Backend developer", like: "Loki `/loki/api/v1/query_range` response (resultType streams)",
    asks: "Show me checkout's log lines around the incident", tool: "loki_query_range",
    text: JSON.stringify({ status: "success", data: { resultType: "streams", result, stats } }),
    records: (j) => j.data.result, key: ["stream.level", "values"],
  };
}

// 2. Postgres SELECT * over a wide table, as the reference MCP Postgres server returns it (JSON.stringify(rows, null, 2)).
function postgresRows(): Fixture {
  const g = gen(104);
  const rows = Array.from({ length: 50 }, (_, i) => {
    const created = BASE - g.int(1, 40) * 86_400_000;
    const status = g.pick(["active", "active", "active", "pending", "suspended"]);
    return {
      id: 10_400 + i, uuid: g.uuid(), email: `user${10_400 + i}@${g.pick(["gmail.com", "acme.io", "outlook.com"])}`,
      email_verified_at: status === "pending" ? null : iso(created + 600_000), full_name: `${g.pick(["Maya", "Liam", "Priya", "Noah", "Zara"])} ${g.pick(["Chen", "Patel", "Kim", "Okafor"])}`,
      display_name: null, avatar_url: g.r() < 0.5 ? `https://cdn.acme.io/avatars/${g.hex(32)}.png` : null, phone: g.r() < 0.3 ? `+1555${g.digits(7)}` : null,
      password_hash: `$2b$12$${g.b62(53)}`, role: g.r() < 0.05 ? "admin" : "member", status, locale: "en-US", timezone: g.pick(["America/New_York", "Europe/London", "Asia/Kolkata"]),
      country: g.pick(["US", "GB", "IN"]), plan: g.pick(["free", "free", "pro", "team"]), stripe_customer_id: g.r() < 0.4 ? `cus_${g.b62(14)}` : null,
      last_login_at: iso(BASE - g.int(1, 400) * 3_600_000), login_count: g.int(0, 300), failed_login_attempts: g.int(0, 3), mfa_enabled: g.r() < 0.3,
      marketing_opt_in: g.r() < 0.5, referral_code: g.b62(8).toUpperCase(), referred_by: g.r() < 0.2 ? g.int(10_000, 10_399) : null,
      bio: g.r() < 0.3 ? `${g.pick(["Engineer", "Designer", "Founder"])} based in ${g.pick(["NYC", "London", "Pune"])}. `.repeat(g.int(8, 25)) : null,
      preferences: { theme: g.pick(["light", "dark", "system"]), notifications: { email: true, sms: false, push: g.r() < 0.5 }, beta_features: [] },
      metadata: { signup_source: g.pick(["web", "ios", "android"]), utm: { source: g.pick(["google", "newsletter", "direct"]), medium: "cpc", campaign: "fall-2026" } },
      created_at: iso(created), updated_at: iso(created + g.int(1, 30) * 86_400_000), deleted_at: null,
    };
  });
  return {
    name: "postgres-rows", role: "Backend developer", like: "Postgres `SELECT * FROM users`, rows as objects (MCP reference Postgres server output)",
    asks: "Which users signed up this month and are still pending?", tool: "query",
    text: JSON.stringify(rows, null, 2), records: (j) => j, key: ["id", "email", "status", "created_at"],
    config: { fields: ["id", "email", "status", "plan", "created_at", "email_verified_at"] },
  };
}

const DAYS = Array.from({ length: 14 }, (_, d) => iso(BASE - (13 - d) * 86_400_000).slice(0, 10));
const COUNTRIES = ["US", "GB", "IN", "DE", "BR", "JP"];
function aggRows(seed: number) {
  const g = gen(seed);
  return DAYS.flatMap((day) => COUNTRIES.map((country) => {
    const orders = g.int(200, 4000);
    const revenue = Math.round(orders * (30 + g.r() * 40) * 100) / 100;
    return { day, country, orders, revenue, aov: Math.round((revenue / orders) * 100) / 100 };
  }));
}
const AGG_META = [{ name: "day", type: "Date" }, { name: "country", type: "LowCardinality(String)" }, { name: "orders", type: "UInt64" },
  { name: "revenue", type: "Float64" }, { name: "aov", type: "Float64" }];
const CH_STATS = { rows: 84, rows_before_limit_at_least: 84, statistics: { elapsed: 0.0123, rows_read: 1834567, bytes_read: 45678901 } };
// ClickHouse prints FORMAT JSON / JSONCompact with tab indents and one row per line.
const chText = (meta: J, data: J[]) =>
  `{\n\t"meta":\n\t[\n${meta.map((m: J) => `\t\t${JSON.stringify(m)}`).join(",\n")}\n\t],\n\n\t"data":\n\t[\n${data.map((d) => `\t\t${JSON.stringify(d)}`).join(",\n")}\n\t],\n\n\t"rows": ${CH_STATS.rows},\n\n\t"rows_before_limit_at_least": ${CH_STATS.rows_before_limit_at_least},\n\n\t"statistics":\n\t${JSON.stringify(CH_STATS.statistics)}\n}\n`;

// 3a. OLAP aggregate as row objects: ClickHouse FORMAT JSON (UInt64 quoted, as ClickHouse does by default).
function clickhouseAgg(): Fixture {
  const data = aggRows(105).map((x) => ({ ...x, orders: String(x.orders) }));
  return {
    name: "clickhouse-agg", role: "Data analyst", like: "ClickHouse `FORMAT JSON` result of a GROUP BY day, country",
    asks: "Revenue by country per day for the last two weeks", tool: "clickhouse_query",
    text: chText(AGG_META, data), records: (j) => j.data, key: ["day", "country", "orders", "revenue"],
  };
}

// 3b. Same aggregate from BigQuery jobs.query: rows are {f: [{v}]} cells, column names only in schema.
function bigqueryAgg(): Fixture {
  const rows = aggRows(106).map((x) => ({ f: Object.values(x).map((v) => ({ v: String(v) })) }));
  const schema = { fields: AGG_META.map((m) => ({ name: m.name, type: m.type.includes("String") ? "STRING" : m.type === "Date" ? "DATE" : m.type === "UInt64" ? "INTEGER" : "FLOAT", mode: "NULLABLE" })) };
  return {
    name: "bigquery-agg", role: "Data analyst", like: "BigQuery `jobs.query` response (schema.fields + rows[].f[].v)",
    asks: "Revenue by country per day for the last two weeks", tool: "bigquery_query",
    text: JSON.stringify({ kind: "bigquery#queryResponse", schema, jobReference: { projectId: "acme-analytics", jobId: "job_Xb2Qp9kLm3NvR8sT1uW4yZ6aC0d", location: "US" },
      totalRows: "84", rows, totalBytesProcessed: "45678901", jobComplete: true, cacheHit: false, queryId: "job_Xb2Qp9kLm3NvR8sT1uW4yZ6aC0d" }, null, 2),
    records: (j) => j.rows, key: ["f.v"], mustContain: ["day", "country", "orders", "revenue"],
  };
}

// 4. Columnar: ClickHouse FORMAT JSONCompact (column list + arrays of values). Trino, Snowflake and
// Databricks SQL APIs return the same idea (a column list and data as arrays of arrays).
function clickhouseColumnar(): Fixture {
  const data = aggRows(107).map((x) => [x.day, x.country, String(x.orders), x.revenue, x.aov]);
  return {
    name: "clickhouse-columnar", role: "Data analyst", like: "ClickHouse `FORMAT JSONCompact` result (meta + data as arrays)",
    asks: "Revenue by country per day for the last two weeks", tool: "clickhouse_query_compact",
    text: chText(AGG_META, data), records: () => [], key: [], mustContain: ["2026-11-12", "aov", ...data.slice(-3).map((d) => String(d[3]))],
  };
}

// 5. kubectl get pods -o json (4-space indent, as kubectl prints it).
function k8sPods(): Fixture {
  const g = gen(108);
  const deploys = [["checkout", "registry.acme.io/checkout:2.14.3"], ["cart", "registry.acme.io/cart:1.9.0"], ["inventory", "registry.acme.io/inventory:3.2.1"]] as const;
  const items = Array.from({ length: 40 }, (_, i) => {
    const [app, image] = deploys[i % 3]!;
    const hash = ["7d9f8c6b5", "5c4b7f9d8", "6f8d9c7b4"][i % 3]!;
    const name = `${app}-${hash}-${g.b62(5).toLowerCase()}`;
    const crash = app === "inventory" && g.r() < 0.4;
    const started = iso(BASE - g.int(1, 72) * 3_600_000);
    const container = {
      containerID: `containerd://${g.hex(64)}`, image, imageID: `${image.split(":")[0]}@sha256:${g.hex(64)}`,
      lastState: crash ? { terminated: { containerID: `containerd://${g.hex(64)}`, exitCode: 137, finishedAt: started, reason: "OOMKilled", startedAt: started } } : {},
      name: "app", ready: !crash, restartCount: crash ? g.int(5, 40) : g.int(0, 1), started: !crash,
      state: crash ? { waiting: { message: `back-off 5m0s restarting failed container=app pod=${name}_prod(${g.uuid()})`, reason: "CrashLoopBackOff" } } : { running: { startedAt: started } },
    };
    const cond = (type: string, status: string) => ({ lastProbeTime: null, lastTransitionTime: started, status, type });
    return {
      apiVersion: "v1", kind: "Pod",
      metadata: {
        creationTimestamp: started, generateName: `${app}-${hash}-`,
        labels: { "app.kubernetes.io/name": app, "app.kubernetes.io/part-of": "shop", "pod-template-hash": hash },
        name, namespace: "prod",
        ownerReferences: [{ apiVersion: "apps/v1", blockOwnerDeletion: true, controller: true, kind: "ReplicaSet", name: `${app}-${hash}`, uid: g.uuid() }],
        resourceVersion: String(g.int(1_000_000, 9_999_999)), uid: g.uuid(),
      },
      spec: {
        containers: [{
          env: [{ name: "JAVA_OPTS", value: "-Xmx512m" }, { name: "OTEL_SERVICE_NAME", value: app }, { name: "DB_HOST", value: "postgres.prod.svc.cluster.local" }],
          image, imagePullPolicy: "IfNotPresent", name: "app", ports: [{ containerPort: 8080, name: "http", protocol: "TCP" }],
          resources: { limits: { cpu: "1", memory: "768Mi" }, requests: { cpu: "250m", memory: "512Mi" } },
          terminationMessagePath: "/dev/termination-log", terminationMessagePolicy: "File",
          volumeMounts: [{ mountPath: "/var/run/secrets/kubernetes.io/serviceaccount", name: `kube-api-access-${g.b62(5).toLowerCase()}`, readOnly: true }],
        }],
        dnsPolicy: "ClusterFirst", enableServiceLinks: true, nodeName: `ip-10-0-${g.int(1, 3)}-${g.int(10, 250)}.ec2.internal`, preemptionPolicy: "PreemptLowerPriority",
        priority: 0, restartPolicy: "Always", schedulerName: "default-scheduler", securityContext: {}, serviceAccount: "default", serviceAccountName: "default",
        terminationGracePeriodSeconds: 30,
        tolerations: [{ effect: "NoExecute", key: "node.kubernetes.io/not-ready", operator: "Exists", tolerationSeconds: 300 },
          { effect: "NoExecute", key: "node.kubernetes.io/unreachable", operator: "Exists", tolerationSeconds: 300 }],
        volumes: [{ name: "kube-api-access", projected: { defaultMode: 420, sources: [{ serviceAccountToken: { expirationSeconds: 3607, path: "token" } },
          { configMap: { items: [{ key: "ca.crt", path: "ca.crt" }], name: "kube-root-ca.crt" } },
          { downwardAPI: { items: [{ fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" }, path: "namespace" }] } }] } }],
      },
      status: {
        conditions: [cond("PodReadyToStartContainers", "True"), cond("Initialized", "True"), cond("Ready", crash ? "False" : "True"),
          cond("ContainersReady", crash ? "False" : "True"), cond("PodScheduled", "True")],
        containerStatuses: [container], hostIP: `10.0.${g.int(1, 3)}.${g.int(10, 250)}`, phase: "Running",
        podIP: `10.1.${g.int(0, 255)}.${g.int(2, 250)}`, qosClass: "Burstable", startTime: started,
      },
    };
  });
  return {
    name: "k8s-pods", role: "SRE / platform", like: "`kubectl get pods -o json` (v1 List of Pod)",
    asks: "Which pods are crash-looping, and on which node?", tool: "kubectl_get",
    text: JSON.stringify({ apiVersion: "v1", items, kind: "List", metadata: { resourceVersion: "" } }, null, 4),
    records: (j) => j.items,
    key: ["metadata.name", "metadata.labels.app.kubernetes.io/name", "status.phase", "status.containerStatuses.restartCount",
      "status.containerStatuses.state.waiting.reason", "spec.nodeName"],
    config: { fields: ["metadata.name", "metadata.labels.app.kubernetes.io/name", "spec.nodeName", "status.phase", "status.containerStatuses.ready",
      "status.containerStatuses.restartCount", "status.containerStatuses.state", "status.containerStatuses.lastState.terminated.reason"] },
  };
}

// 6. Sentry: GET /api/0/projects/{org}/{project}/issues/ (a bare JSON array).
function sentryIssues(): Fixture {
  const g = gen(109);
  const errs = [["TypeError", "Cannot read properties of undefined (reading 'id')", "app/checkout/PaymentForm.tsx", "handleSubmit"],
    ["ChunkLoadError", "Loading chunk 412 failed.", "webpack/runtime/jsonp", "<anonymous>"],
    ["AxiosError", "Request failed with status code 502", "app/api/client.ts", "request"],
    ["RangeError", "Maximum call stack size exceeded", "app/cart/useCart.ts", "recompute"]] as const;
  const issues = Array.from({ length: 25 }, (_, i) => {
    const [type, value, filename, fn] = g.pick(errs);
    const id = String(4_507_000_000 + g.int(0, 999_999));
    const assigned = g.r() < 0.3 ? { type: "user", id: String(g.int(100, 999)), name: g.pick(["Maya Chen", "Liam Kim"]), email: g.pick(["maya@acme.io", "liam@acme.io"]) } : null;
    return {
      id, shareId: null, shortId: `CHECKOUT-WEB-${(1000 + i).toString(36).toUpperCase()}`, title: `${type}: ${value}`, culprit: `${filename} in ${fn}`,
      permalink: `https://acme.sentry.io/issues/${id}/`, logger: null, level: "error", status: "unresolved", statusDetails: {}, substatus: g.pick(["ongoing", "regressed", "new"]),
      isPublic: false, platform: "javascript", project: { id: "4505811", name: "checkout-web", slug: "checkout-web", platform: "javascript-react" }, type: "error",
      metadata: { value, type, filename, function: fn, display_title_with_tree_label: false, in_app_frame_mix: "in-app-only" },
      numComments: g.int(0, 4), assignedTo: assigned, isBookmarked: false, isSubscribed: false, subscriptionDetails: null, hasSeen: g.r() < 0.5,
      annotations: [], issueType: "error", issueCategory: "error", priority: g.pick(["high", "medium", "low"]), priorityLockedAt: null,
      isUnhandled: g.r() < 0.6, count: String(g.int(5, 20_000)), userCount: g.int(1, 3000),
      firstSeen: iso(BASE - g.int(2, 60) * 86_400_000), lastSeen: iso(BASE - g.int(0, 3_600_000)),
      stats: { "24h": Array.from({ length: 24 }, (_, h) => [Math.floor(BASE / 1000) - (23 - h) * 3600, g.int(0, 400)]) },
    };
  });
  return {
    name: "sentry-issues", role: "On-call developer", like: "Sentry `GET /api/0/projects/{org}/{project}/issues/`",
    asks: "What are the top unresolved errors and who owns them?", tool: "sentry_list_issues",
    text: JSON.stringify(issues), records: (j) => j, key: ["shortId", "title", "culprit", "count", "userCount", "lastSeen", "assignedTo"],
  };
}

// 7. Stripe: GET /v1/charges?limit=50 (Stripe pretty-prints with 2 spaces).
function stripeCharges(): Fixture {
  const g = gen(110);
  const data = Array.from({ length: 50 }, () => {
    const failed = g.r() < 0.2;
    const amount = g.int(5, 400) * 100 + 99;
    const id = `ch_3Q${g.b62(22)}`;
    const email = `${g.pick(["maya", "liam", "priya", "noah"])}${g.int(1, 999)}@example.com`;
    return {
      id, object: "charge", amount, amount_captured: failed ? 0 : amount, amount_refunded: 0, application: null, application_fee: null, application_fee_amount: null,
      balance_transaction: failed ? null : `txn_3Q${g.b62(22)}`,
      billing_details: { address: { city: null, country: "US", line1: null, line2: null, postal_code: String(g.int(10000, 99999)), state: null }, email, name: null, phone: null },
      calculated_statement_descriptor: "ACME SHOP", captured: !failed, created: Math.floor(BASE / 1000) - g.int(0, 86_400), currency: "usd",
      customer: `cus_${g.b62(14)}`, description: null, destination: null, dispute: null, disputed: false,
      failure_balance_transaction: null, failure_code: failed ? g.pick(["card_declined", "expired_card", "insufficient_funds"]) : null,
      failure_message: failed ? g.pick(["Your card was declined.", "Your card has expired.", "Your card has insufficient funds."]) : null,
      fraud_details: {}, invoice: null, livemode: false, metadata: { order_id: String(g.int(100000, 999999)) }, on_behalf_of: null, order: null,
      outcome: { network_status: failed ? "declined_by_network" : "approved_by_network", reason: failed ? "generic_decline" : null, risk_level: "normal",
        risk_score: g.int(5, 70), seller_message: failed ? "The bank did not return any further details with this decline." : "Payment complete.", type: failed ? "issuer_declined" : "authorized" },
      paid: !failed, payment_intent: `pi_3Q${g.b62(22)}`, payment_method: `pm_1Q${g.b62(22)}`,
      payment_method_details: { card: { amount_authorized: failed ? null : amount, brand: g.pick(["visa", "mastercard", "amex"]),
        checks: { address_line1_check: null, address_postal_code_check: "pass", cvc_check: "pass" }, country: "US", exp_month: g.int(1, 12), exp_year: g.int(2027, 2031),
        extended_authorization: { status: "disabled" }, fingerprint: g.b62(16), funding: "credit", incremental_authorization: { status: "unavailable" },
        installments: null, last4: g.digits(4), mandate: null, multicapture: { status: "unavailable" }, network: "visa", network_token: { used: false },
        overcapture: { maximum_amount_capturable: amount, status: "unavailable" }, three_d_secure: null, wallet: null }, type: "card" },
      radar_options: {}, receipt_email: email, receipt_number: null,
      receipt_url: `https://pay.stripe.com/receipts/payment/CAcaFwoVYWNjdF8x${g.b62(30)}KO${g.b62(10)}MgY${g.b62(60)}`,
      refunded: false, review: null, shipping: null, source: null, source_transfer: null, statement_descriptor: null, statement_descriptor_suffix: null,
      status: failed ? "failed" : "succeeded", transfer_data: null, transfer_group: null,
    };
  });
  return {
    name: "stripe-charges", role: "Support / finance", like: "Stripe `GET /v1/charges` list object",
    asks: "Which charges failed today, for whom, and why?", tool: "stripe_list_charges",
    text: JSON.stringify({ object: "list", data, has_more: true, url: "/v1/charges" }, null, 2),
    records: (j) => j.data, key: ["id", "amount", "currency", "status", "customer", "created", "failure_code", "billing_details.email"],
    config: { fields: ["id", "amount", "currency", "status", "customer", "created", "failure_code", "failure_message", "billing_details.email", "outcome.seller_message"] },
  };
}

// 8. One trace as OTLP/JSON (ExportTraceServiceRequest): resourceSpans[] per service, spans nested two arrays down.
function otelTrace(): Fixture {
  const g = gen(111);
  const traceId = g.hex(32);
  const attr = (key: string, v: string | number) => ({ key, value: typeof v === "number" ? { intValue: String(v) } : { stringValue: v } });
  const resourceSpans = ["frontend", "checkout", "cart", "inventory"].map((service) => ({
    resource: { attributes: [attr("service.name", service), attr("service.version", "2.14.3"), attr("deployment.environment", "production"),
      attr("telemetry.sdk.language", "java"), attr("telemetry.sdk.name", "opentelemetry"), attr("telemetry.sdk.version", "1.42.1"), attr("host.name", `ip-10-0-1-${g.int(10, 250)}`)] },
    scopeSpans: [{ scope: { name: "io.opentelemetry.spring-webmvc-6.0", version: "2.8.0-alpha" },
      spans: Array.from({ length: 30 }, () => {
        const start = BigInt(BASE) * 1_000_000n + BigInt(g.int(0, 900_000_000));
        const error = g.r() < 0.1;
        return {
          traceId, spanId: g.hex(16), parentSpanId: g.hex(16), name: g.pick(["GET /api/cart", "POST /api/checkout", "SELECT orders", "redis GET", "HTTP POST inventory"]),
          kind: g.pick([1, 2, 3]), startTimeUnixNano: String(start), endTimeUnixNano: String(start + BigInt(g.int(200_000, 900_000_000))),
          attributes: [attr("http.request.method", "GET"), attr("http.response.status_code", error ? 500 : 200), attr("server.address", `${service}.prod.svc`), attr("thread.name", "http-nio-8080-exec-3")],
          status: error ? { code: 2, message: "Read timed out" } : {},
        };
      }) }],
  }));
  return {
    name: "otel-trace", role: "Backend developer", like: "OTLP/JSON trace export (resourceSpans → scopeSpans → spans)",
    asks: "Where does the time go in this checkout trace?", tool: "get_trace",
    text: JSON.stringify({ resourceSpans }), records: (j) => j.resourceSpans,
    key: ["resource.attributes.value.stringValue", "scopeSpans.spans.name", "scopeSpans.spans.startTimeUnixNano", "scopeSpans.spans.endTimeUnixNano"],
  };
}

export const FIXTURES = [esLogs, cloudwatchLogs, lokiStreams, postgresRows, clickhouseAgg, bigqueryAgg, clickhouseColumnar, k8sPods, sentryIssues, stripeCharges, otelTrace];

// True when v has a non-empty leaf under the dotted path (keys may hold dots, arrays are walked).
function has(v: J, p: string[]): boolean {
  if (Array.isArray(v)) return v.some((x) => has(x, p));
  if (!p.length) return v !== null && v !== undefined && v !== "" && !(typeof v === "object" && !Object.keys(v).length);
  if (!v || typeof v !== "object") return false;
  return Object.entries(v).some(([k, c]) => {
    const ks = k.split(".");
    return ks.every((s, i) => p[i] === s) && has(c, p.slice(ks.length));
  });
}

export interface Measure {
  raw: number;
  minified: number;
  shaped: number;
  passthrough?: string;
  shown?: string;
  leftOut?: string;
  missing: string[];
  text: string;
}

export function measure(f: Fixture, policy?: ToolPolicy): Measure {
  const cfg = policy ? { tools: { [f.tool]: policy } } : {};
  const raw = o200k.count(f.text);
  const minified = o200k.count(JSON.stringify(JSON.parse(f.text)));
  const out = shapeToolText(f.text, f.tool, cfg, new ResponseStore(1));
  const missing = (f.mustContain ?? []).filter((s) => !(out?.text ?? f.text).includes(s));
  if (!out) {
    const why = shape(f.text, { fields: "auto" }).passthrough;
    return { raw, minified, shaped: raw, passthrough: why === "no_records" || why === "not_json" ? why : "no_gain", missing, text: f.text };
  }
  const lines = out.text.split("\n");
  const summary = lines.find((l) => / showing \d+ of \d+/.test(l));
  const same = lines.find((l) => l.startsWith("# same in every record:")) ?? "";
  const rows = lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  const records = f.records(JSON.parse(f.text));
  for (const k of f.key) {
    const p = k.split(".");
    const hoisted = new RegExp(`(: | · )${k.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}[.=]`).test(same);
    if (!hoisted && rows.some((row, i) => has(records[i], p) && !has(row, p))) missing.push(k);
  }
  return {
    raw, minified, shaped: out.after, missing, text: out.text,
    shown: summary?.match(/showing (\d+ of \d+)/)?.[1],
    leftOut: lines.find((l) => l.startsWith("# left out fields:"))?.slice("# left out fields: ".length),
  };
}

const pct = (a: number, b: number) => `${Math.round((100 * (b - a)) / b)}%`;
const cell = (m: Measure) => m.passthrough
  ? `${m.raw.toLocaleString("en-US")} | ${m.minified.toLocaleString("en-US")} | — (passes through: ${m.passthrough}) | 0% | all |`
  : `${m.raw.toLocaleString("en-US")} | ${m.minified.toLocaleString("en-US")} | ${m.shaped.toLocaleString("en-US")} | ${pct(m.shaped, m.raw)} (${pct(m.shaped, m.minified)} vs minified) | ${m.shown} |`;

if (import.meta.main) {
  const OUT = "bench/out/usecases";
  mkdirSync(OUT, { recursive: true });
  const table = ["| fixture (synthetic) | raw | raw minified | shaped | saved | records shown | key fields missing from rows |", "|---|---|---|---|---|---|---|"];
  const details: string[] = [];
  for (const make of FIXTURES) {
    const f = make();
    const m = measure(f);
    writeFileSync(`${OUT}/${f.name}.txt`, m.text);
    table.push(`| ${f.name} | ${cell(m)} ${m.missing.join(", ") || "none"} |`);
    details.push(`${f.name} (${f.like})\n  left out: ${m.leftOut ?? "—"}`);
    if (f.config) {
      const c = measure(f, f.config);
      writeFileSync(`${OUT}/${f.name}.config.txt`, c.text);
      table.push(`| ${f.name} + config | ${cell(c)} ${c.missing.join(", ") || "none"} |`);
      details.push(`  with config ${JSON.stringify({ tools: { [f.tool]: f.config } })}\n  left out: ${c.leftOut ?? "—"}`);
    }
  }
  console.log("Token counts are o200k. Every fixture is synthetic (seeded); see bench/usecases.ts.\n");
  console.log(table.join("\n"));
  console.log(`\n${details.join("\n")}`);
}
