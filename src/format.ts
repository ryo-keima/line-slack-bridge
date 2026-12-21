import type { LineMessage } from "./types";

/** Escape the three characters Slack treats specially in message text. */
export function escapeSlack(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Convert a LINE message into Slack mrkdwn text. Never throws on unknown types. */
export function formatMessage(message: LineMessage): string {
  switch (message.type) {
    case "text":
      return escapeSlack(message.text ?? "");
    case "sticker":
      return "（スタンプ）";
    case "image":
      return "（画像が届きました）";
    case "video":
      return "（動画が届きました）";
    case "audio":
      return "（音声が届きました）";
    case "file":
      return message.fileName
        ? `（ファイルが届きました: ${escapeSlack(message.fileName)}）`
        : "（ファイルが届きました）";
    case "location":
      return formatLocation(message);
    default:
      return `（${escapeSlack(message.type)}が届きました）`;
  }
}

function formatLocation(message: LineMessage): string {
  const lines = ["（位置情報が届きました）"];
  if (message.title) lines.push(escapeSlack(message.title));
  if (message.address) lines.push(escapeSlack(message.address));
  if (typeof message.latitude === "number" && typeof message.longitude === "number") {
    lines.push(`https://www.google.com/maps?q=${message.latitude},${message.longitude}`);
  }
  return lines.join("\n");
}

export function formatFollow(displayName: string): string {
  return `${escapeSlack(displayName)} さんが友だち追加しました`;
}

export function formatUnfollow(userId: string): string {
  return `${escapeSlack(userId)} がブロックしました`;
}

/** YYYY-MM-DD of the given epoch milliseconds in Japan Standard Time (UTC+9, no DST). */
export function jstDate(epochMs: number): string {
  return new Date(epochMs + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function formatMemberJoined(names: string[]): string {
  return `${names.map(escapeSlack).join("、")} さんがグループに参加しました`;
}

export function formatMemberLeft(userIds: string[]): string {
  return `${userIds.map(escapeSlack).join("、")} がグループを抜けました`;
}

export const BOT_LEFT_TEXT = "公式アカウントがグループから退出しました";
export const UNKNOWN_MEMBER = "（不明なメンバー）";
