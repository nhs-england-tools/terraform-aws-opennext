// Exercises the checked-in bundle (index.js) - the file Terraform zips and deploys -
// with a synthetic S3 event. The AWS clients inside the bundle are mocked at the
// transport layer: every HTTPS request they make is redirected to a local fake of
// S3 and CloudWatch Logs, so the full SDK stack in the bundle is exercised without
// touching AWS.
//
// Run with: yarn test

const assert = require("node:assert/strict");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const zlib = require("node:zlib");
const { after, before, beforeEach, test } = require("node:test");

const BUCKET = "example-cloudfront-logs";
const KEY = "cloudfront/E2EXAMPLE.2026-12-01-10.abcd1234.gz";
const LOG_GROUP = "/aws/cloudfront/example";
const S3_HOST = `${BUCKET}.s3.eu-west-2.amazonaws.com`;
const LOGS_HOST = "logs.eu-west-1.amazonaws.com";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const LOG_FILE = [
  "#Version: 1.0",
  "#Fields: date time x-edge-location sc-bytes c-ip cs-method cs(Host) cs-uri-stem sc-status cs(Referer) cs(User-Agent) cs-uri-query",
  // Rows are deliberately out of time order, and span two dates (two log streams)
  ["2026-12-01", "10:00:05", "LHR50-C1", "512", "192.0.2.10", "GET", "d111111abcdef8.cloudfront.net", "/api/hello", "200", "-", "Mozilla/5.0%2520(test)", "-"],
  ["2026-12-01", "10:00:01", "LHR50-C1", "2048", "192.0.2.11", "GET", "d111111abcdef8.cloudfront.net", "/", "200", "https://example.org/", "curl/8.0", "a=1%2526b=2"],
  ["2026-12-02", "00:00:03", "MAN51-P2", "128", "192.0.2.12", "GET", "d111111abcdef8.cloudfront.net", "/favicon.ico", "404", "-", "curl/8.0", "-"],
].map((row) => (Array.isArray(row) ? row.join("\t") : row)).join("\n") + "\n";

const s3Event = (records = 1) => ({
  Records: Array.from({ length: records }, () => ({
    awsRegion: "eu-west-2",
    s3: {
      bucket: { name: BUCKET },
      // S3 event keys are URL-encoded, with spaces as "+"
      object: { key: encodeURIComponent(KEY).replace(/%20/g, "+") },
    },
  })),
});

const timestamp = (date, time) => new Date(`${date}T${time}Z`).getTime();

// --- Fake AWS ---------------------------------------------------------------

let server;
let handler;
let requests; // every request the bundle sent, in order
let logStreams; // log streams that "exist" in the fake log group
let respondToS3; // (req, res) => void
let respondToPutLogEvents; // (body, res) => void

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/x-amz-json-1.1", ...headers });
  res.end(JSON.stringify(body));
};

const handleLogs = (operation, body, res) => {
  assert.equal(body.logGroupName, LOG_GROUP);

  switch (operation) {
    case "DescribeLogStreams":
      return json(res, 200, {
        logStreams: [...logStreams]
          .filter((name) => name.startsWith(body.logStreamNamePrefix))
          .map((name) => ({ logStreamName: name, uploadSequenceToken: `token-${name}` })),
      });
    case "CreateLogStream":
      logStreams.add(body.logStreamName);
      return json(res, 200, {});
    case "PutLogEvents":
      return respondToPutLogEvents(body, res);
    default:
      return json(res, 400, { __type: "UnknownOperationException", message: operation });
  }
};

const startFakeAws = () =>
  new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const host = req.headers["x-original-host"];
        const raw = Buffer.concat(chunks).toString();
        const operation = (req.headers["x-amz-target"] ?? "").split(".").pop();
        const body = host === LOGS_HOST ? JSON.parse(raw) : raw;
        requests.push({ host, method: req.method, url: req.url, headers: req.headers, operation, body });

        if (host === S3_HOST) return respondToS3(req, res);
        if (host === LOGS_HOST) return handleLogs(operation, body, res);

        res.writeHead(500);
        res.end(`Unexpected host ${host}`);
      });
    });
    server.listen(0, "127.0.0.1", resolve);
  });

const calls = (operation) => requests.filter((request) => request.operation === operation);

before(async () => {
  await startFakeAws();
  const { port } = server.address();

  // The bundle treats Node built-ins as external, so the SDK inside it uses this
  // same https module. Nothing is allowed to reach the real network.
  https.request = (options, callback) =>
    http.request(
      {
        method: options.method,
        path: options.path,
        headers: { ...options.headers, "x-original-host": options.hostname ?? options.host },
        host: "127.0.0.1",
        port,
      },
      callback,
    );

  process.env.AWS_ACCESS_KEY_ID = "test-access-key-id";
  process.env.AWS_SECRET_ACCESS_KEY = "test-secret-access-key";
  delete process.env.AWS_SESSION_TOKEN;
  delete process.env.AWS_PROFILE;
  process.env.LOG_GROUP_NAME = LOG_GROUP;
  process.env.LOG_GROUP_REGION = "eu-west-1";

  ({ handler } = require(path.join(__dirname, "..", "index.js")));
});

beforeEach(() => {
  requests = [];
  logStreams = new Set();
  respondToS3 = (req, res) => {
    res.writeHead(200, { "content-type": "application/x-gzip" });
    res.end(zlib.gzipSync(LOG_FILE));
  };
  respondToPutLogEvents = (body, res) => json(res, 200, { nextSequenceToken: "next" });
});

after(() => new Promise((resolve) => server.close(resolve)));

// --- Tests ------------------------------------------------------------------

test("valid log rows are written to CloudWatch Logs", async () => {
  logStreams.add("2026-12-02"); // one stream already exists, the other must be created

  await handler(s3Event(), {});

  // The log file is fetched from the bucket, key and region named in the event
  const [getObject] = requests.filter((request) => request.host === S3_HOST);
  assert.equal(getObject.method, "GET");
  assert.equal(decodeURIComponent(getObject.url.split("?")[0]), `/${KEY}`);

  // Only the missing log stream is created
  assert.deepEqual(calls("CreateLogStream").map((call) => call.body.logStreamName), ["2026-12-01"]);

  // One PutLogEvents call per date, to the stream named after that date
  const puts = Object.fromEntries(calls("PutLogEvents").map((call) => [call.body.logStreamName, call.body]));
  assert.deepEqual(Object.keys(puts).sort(), ["2026-12-01", "2026-12-02"]);

  for (const [stream, put] of Object.entries(puts)) {
    assert.equal(put.logGroupName, LOG_GROUP);
    assert.equal(put.sequenceToken, `token-${stream}`);
  }

  // Events are sorted by time; fields are renamed, double-decoded and "-" is dropped
  assert.deepEqual(
    puts["2026-12-01"].logEvents.map((event) => ({ ...event, message: JSON.parse(event.message) })),
    [
      {
        timestamp: timestamp("2026-12-01", "10:00:01"),
        message: {
          date: "2026-12-01",
          time: "10:00:01",
          "x-edge-location": "LHR50-C1",
          bytes: "2048",
          ip: "192.0.2.11",
          method: "GET",
          host: "d111111abcdef8.cloudfront.net",
          "uri-stem": "/",
          status: "200",
          referer: "https://example.org/",
          "user-agent": "curl/8.0",
          "uri-query": "a=1&b=2",
          name: "logs:cloudfront",
        },
      },
      {
        timestamp: timestamp("2026-12-01", "10:00:05"),
        message: {
          date: "2026-12-01",
          time: "10:00:05",
          "x-edge-location": "LHR50-C1",
          bytes: "512",
          ip: "192.0.2.10",
          method: "GET",
          host: "d111111abcdef8.cloudfront.net",
          "uri-stem": "/api/hello",
          status: "200",
          "user-agent": "Mozilla/5.0 (test)",
          name: "logs:cloudfront",
        },
      },
    ],
  );
  assert.equal(puts["2026-12-02"].logEvents.length, 1);
  assert.equal(puts["2026-12-02"].logEvents[0].timestamp, timestamp("2026-12-02", "00:00:03"));
  assert.equal(JSON.parse(puts["2026-12-02"].logEvents[0].message).status, "404");

  // Every request carries a v4 UUID invocation id (generated by the bundled uuid package)
  for (const request of requests) {
    assert.match(request.headers["amz-sdk-invocation-id"], UUID_V4);
  }
});

test("a CloudWatch write rejected by the service is reported as an error", async () => {
  respondToPutLogEvents = (body, res) =>
    json(res, 400, { __type: "InvalidParameterException", message: "Log events rejected" });

  await assert.rejects(handler(s3Event(), {}), { name: "InvalidParameterException", message: "Log events rejected" });
  assert.ok(calls("PutLogEvents").length > 0);
});

test("a CloudWatch write that does not return HTTP 200 is reported as an error", async () => {
  respondToPutLogEvents = (body, res) => json(res, 202, {});

  await assert.rejects(handler(s3Event(), {}), /One or more PutLogCommands failed/);
});

test("a missing log file is reported as an error and nothing is written", async () => {
  // S3 errors are XML, so this also covers the bundled XML parser
  respondToS3 = (req, res) => {
    res.writeHead(404, { "content-type": "application/xml" });
    res.end(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        `<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>${KEY}</Key></Error>`,
    );
  };

  await assert.rejects(handler(s3Event(), {}), { name: "NoSuchKey", message: "The specified key does not exist." });
  assert.equal(requests.filter((request) => request.host === LOGS_HOST).length, 0);
});

test("an event without exactly one record is rejected before calling AWS", async () => {
  await assert.rejects(handler(s3Event(2), {}), /Wrong length of event.Records, expected '1', got '2'/);
  assert.equal(requests.length, 0);
});
