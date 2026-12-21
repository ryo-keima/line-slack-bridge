import { describe, expect, it } from "vitest";
import { escapeSlack, formatFollow, formatMessage, formatUnfollow, jstDate } from "../src/format";

describe("formatMessage", () => {
  it("escapes Slack special characters in text", () => {
    expect(formatMessage({ type: "text", text: "a & b <c> <!channel>" })).toBe(
      "a &amp; b &lt;c&gt; &lt;!channel&gt;",
    );
    expect(escapeSlack("&lt;")).toBe("&amp;lt;");
  });
  it("keeps newlines and Japanese text as is", () => {
    expect(formatMessage({ type: "text", text: "こんにちは\n2行目" })).toBe("こんにちは\n2行目");
  });
  it("formats media types", () => {
    expect(formatMessage({ type: "sticker" })).toBe("（スタンプ）");
    expect(formatMessage({ type: "image" })).toBe("（画像が届きました）");
    expect(formatMessage({ type: "video" })).toBe("（動画が届きました）");
    expect(formatMessage({ type: "audio" })).toBe("（音声が届きました）");
  });
  it("includes the file name for files", () => {
    expect(formatMessage({ type: "file", fileName: "見積<1>.pdf" })).toBe("（ファイルが届きました: 見積&lt;1&gt;.pdf）");
    expect(formatMessage({ type: "file" })).toBe("（ファイルが届きました）");
  });
  it("formats a location with a Google Maps link", () => {
    expect(
      formatMessage({ type: "location", title: "KNOXIA & Co", address: "東京都", latitude: 35.68, longitude: 139.76 }),
    ).toBe("（位置情報が届きました）\nKNOXIA &amp; Co\n東京都\nhttps://www.google.com/maps?q=35.68,139.76");
  });
  it("formats unknown types", () => {
    expect(formatMessage({ type: "flex" })).toBe("（flexが届きました）");
  });
});

describe("follow / unfollow text", () => {
  it("formats them", () => {
    expect(formatFollow("太郎")).toBe("太郎 さんが友だち追加しました");
    expect(formatUnfollow("U123")).toBe("U123 がブロックしました");
  });
});

describe("jstDate", () => {
  it("rolls over at midnight JST", () => {
    expect(jstDate(1699973999000)).toBe("2023-11-14");
    expect(jstDate(1699974000000)).toBe("2023-11-15");
  });
});
