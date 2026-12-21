# line-slack-bridge 設計

KNOXIA の LINE 公式アカウント（Messaging API）に届いたメッセージを Slack の #line-inbox に転送する Cloudflare Worker。一方向（LINE → Slack）のみで、LINE への自動返信・送信は一切しない。

## エンドポイント
- POST /line/webhook … LINE Webhook
- GET /health … "ok"
- それ以外は 404

## 処理
1. 署名検証: `x-line-signature` = base64( HMAC-SHA256( key = LINE_CHANNEL_SECRET, data = 生のリクエストボディ ) )。JSON パースより前に検証し、定数時間比較。無い・不一致は 401。
2. `events` が空（コンソールの「検証」）は 200。
3. 200 を即返し、転送は ctx.waitUntil で非同期。イベントは順番に処理。
4. `source.type !== "user"`（group/room）はログだけ出して無視。対応イベントは message / follow / unfollow のみ。
5. 重複防止: KV `line-seen:{webhookEventId}`（TTL 1日）。再送（isRedelivery）も同じキーで吸収。
6. 送信者: `GET https://api.line.me/v2/bot/profile/{userId}`（Bearer LINE_CHANNEL_ACCESS_TOKEN）。KV `line-profile:{userId}` に 1 日キャッシュ。失敗時は userId を名前にする（キャッシュしない）。unfollow はプロフィールを取得せず、キャッシュがあれば使う。
7. Slack: chat.postMessage、`username` = `{名前}（LINE）`、`icon_url` = pictureUrl。
8. スレッド: 送信者ごと・JST の日ごとに最初の投稿を親（通常の投稿）にし、その ts を KV `line-thread:{userId}:{YYYY-MM-DD}`（TTL 2日）に保存。以降は `thread_ts` で返信。

## 本文
- text: Slack 用に `& < >` をエスケープ
- sticker: （スタンプ） / image・video・audio: （画像が届きました）など / file: ファイル名つき
- location: タイトル・住所と Google Maps リンク
- その他: （{type}が届きました）
- follow: `{名前} さんが友だち追加しました` / unfollow: `{userId} がブロックしました`

## 設定
- vars: SLACK_CHANNEL_ID（プレースホルダ `CHANGE_ME`）
- KV: BRIDGE_KV（id はプレースホルダ。作り方は wrangler.toml のコメントと README）
- secrets: LINE_CHANNEL_SECRET, LINE_CHANNEL_ACCESS_TOKEN, SLACK_BOT_TOKEN（GitHub Secrets からデプロイ時に同期）

## 構成
src/index.ts（ルーティング）, src/line.ts（Webhook 処理・プロフィール）, src/slack.ts（投稿・スレッド）, src/format.ts（本文整形）, src/crypto.ts（HMAC・定数時間比較）, src/kv.ts, src/types.ts, src/env.ts。
test/ は vitest。fetch と KV はモック。
