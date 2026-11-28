import { S3Client } from "@aws-sdk/client-s3";
import { GetParametersCommand, SSMClient } from "@aws-sdk/client-ssm";
import { serve } from "@hono/node-server";
import { createAppleSyncApp } from "./apple-sync-app.js";
import { s3SyncStore } from "./apple-sync.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

function listenAddress(): { hostname: string; port: number } {
  const raw = process.env.AWS_LAMBDA_HTTP_ENDPOINT ?? "localhost:3001";
  const [hostname, port] = raw.split(":");
  if (!hostname || !port) throw new Error("AWS_LAMBDA_HTTP_ENDPOINT must be host:port");
  return { hostname, port: Number(port) };
}

const ssm = new SSMClient({});
const currentParameter = required("APPLE_SYNC_TOKEN_CURRENT_PARAMETER");
const previousParameter = process.env.APPLE_SYNC_TOKEN_PREVIOUS_PARAMETER;
const environment = required("APPLE_SYNC_ENVIRONMENT");
if (environment !== "staging" && environment !== "production") throw new Error("APPLE_SYNC_ENVIRONMENT must be staging or production");
let cachedTokens: { expires: number; values: string[] } | undefined;

async function tokens(): Promise<readonly string[]> {
  if (cachedTokens && cachedTokens.expires > Date.now()) return cachedTokens.values;
  const names = previousParameter ? [currentParameter, previousParameter] : [currentParameter];
  const result = await ssm.send(new GetParametersCommand({ Names: names, WithDecryption: true }));
  const invalid = result.InvalidParameters ?? [];
  if (invalid.includes(currentParameter)) throw new Error("Current Apple sync token parameter is unavailable");
  const values = result.Parameters?.map((parameter) => parameter.Value).filter((value): value is string => Boolean(value)) ?? [];
  if (!values.length) throw new Error("Apple sync tokens are not configured");
  cachedTokens = { expires: Date.now() + 30_000, values };
  return values;
}

const app = createAppleSyncApp({
  tokens,
  store: s3SyncStore(new S3Client({}), required("TABLES_BUCKET"), environment),
});

serve({ fetch: app.fetch, ...listenAddress() }, (info) => {
  console.info(`apple sync receiver listening on ${info.address}:${info.port}`);
});
