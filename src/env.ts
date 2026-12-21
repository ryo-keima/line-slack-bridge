export interface Env {
  BRIDGE_KV: KVNamespace;
  // Plain vars (wrangler.toml)
  SLACK_CHANNEL_ID: string;
  // Secrets
  LINE_CHANNEL_SECRET: string;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  SLACK_BOT_TOKEN: string;
}
