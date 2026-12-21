export interface Env {
  BRIDGE_KV: KVNamespace;
  // Plain vars (wrangler.toml)
  SLACK_CHANNEL_ID: string;
  /** Slack member ID (U...) invited to every private group channel the bridge creates. */
  SLACK_OWNER_USER_ID: string;
  // Secrets
  LINE_CHANNEL_SECRET: string;
  LINE_CHANNEL_ACCESS_TOKEN: string;
  SLACK_BOT_TOKEN: string;
  /** Slack app Signing Secret; verifies POST /slack/events (Slack -> LINE). */
  SLACK_SIGNING_SECRET: string;
}
