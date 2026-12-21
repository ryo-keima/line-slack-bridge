# line-slack-bridge 設計

KNOXIA の LINE 公式アカウント（Messaging API）に届いたメッセージを Slack に転送する（1 対 1 は #line-inbox、グループは #line-<グループ名> を自動作成） Cloudflare Worker。一方向（LINE → Slack）のみで、LINE への自動返信・送信は一切しない。

## エンドポイント
- POST /line/webhook … LINE Webhook
- GET /health … "ok"
- それ以外は 404

## 処理
1. 署名検証: `x-line-signature` = base64( HMAC-SHA256( key = LINE_CHANNEL_SECRET, data = 生のリクエストボディ ) )。JSON パースより前に検証し、定数時間比較。無い・不一致は 401。
2. `events` が空（コンソールの「検証」）は 200。
3. 200 を即返し、転送は ctx.waitUntil で非同期。イベントは順番に処理。
4. `source.type`: `user` は従来どおり（message / follow / unfollow、#line-inbox）。`group` / `room` は下記「グループ」。それ以外はログだけ出して無視。
5. 重複防止: KV `line-seen:{webhookEventId}`（TTL 1日）。再送（isRedelivery）も同じキーで吸収。
6. 送信者: `GET https://api.line.me/v2/bot/profile/{userId}`（Bearer LINE_CHANNEL_ACCESS_TOKEN）。KV `line-profile:{userId}` に 1 日キャッシュ。失敗時は userId を名前にする（キャッシュしない）。unfollow はプロフィールを取得せず、キャッシュがあれば使う。
7. Slack: chat.postMessage、`username` = `{名前}（LINE）`、`icon_url` = pictureUrl。
8. スレッド: 送信者ごと・JST の日ごとに最初の投稿を親（通常の投稿）にし、その ts を KV `line-thread:{userId}:{YYYY-MM-DD}`（TTL 2日）に保存。以降は `thread_ts` で返信。

## グループ（group / room）
- 対応イベント: message / join / leave / memberJoined / memberLeft。
- 宛先: KV `line-group-channel:{groupId|roomId}`（TTL なし）に Slack チャンネル ID。無ければ作成する。
  - 名前: group は `GET /v2/bot/group/{groupId}/summary` の groupName → `line-` + slug（NFKC・小文字・文字/数字/`-`/`_` 以外は `-`・連続 `-` を 1 つに・前後の `-` を除去・全体 80 文字まで）。空なら `line-` + id 末尾 8 文字。room は `line-room-` + roomId 末尾 8 文字。
  - `conversations.create`（`is_private: true`）。`name_taken` は `-2`〜`-9` を付けて再試行。続けて `conversations.invite`（`SLACK_OWNER_USER_ID`、`already_in_channel` は無視）、KV 保存、接続メッセージ投稿。
  - ロック KV `line-group-creating:{id}`（TTL 60 秒）で同時作成を抑える。ロック中は対応を 1 秒おき 3 回読み、無ければ #line-inbox に注記つきで転送。
  - 作成失敗時は #line-inbox に `【グループ「{名前}」】` を付けて転送し、Slack のエラーをログに出す。
- 投稿: チャンネル内はスレッドに分けず最上位。`username` = `{名前}（LINE）`、`icon_url`。送信者は `GET /v2/bot/{group|room}/{id}/member/{userId}` → `GET /v2/bot/profile/{userId}` → userId の順（KV `line-gprofile:{id}:{userId}`、1 日キャッシュ）。`userId` が無ければ「（不明なメンバー）」。
- join: チャンネルを作成・確認して接続メッセージ（作成時に投稿済みなら重複させない）。leave: 既存の対応先に `公式アカウントがグループから退出しました`（対応は残す。対応が無ければ何もしない）。memberJoined: `{名前} さんがグループに参加しました`。memberLeft: `{userId} がグループを抜けました`。
- Slack スコープ: chat:write, chat:write.customize, groups:write（非公開チャンネルの作成と招待）。

## 本文
- text: Slack 用に `& < >` をエスケープ
- sticker: （スタンプ） / image・video・audio: （画像が届きました）など / file: ファイル名つき
- location: タイトル・住所と Google Maps リンク
- その他: （{type}が届きました）
- follow: `{名前} さんが友だち追加しました` / unfollow: `{userId} がブロックしました`

## 設定
- vars: SLACK_CHANNEL_ID, SLACK_OWNER_USER_ID（どちらもプレースホルダ `CHANGE_ME`）
- KV: BRIDGE_KV（id はプレースホルダ。作り方は wrangler.toml のコメントと README）
- secrets: LINE_CHANNEL_SECRET, LINE_CHANNEL_ACCESS_TOKEN, SLACK_BOT_TOKEN（GitHub Secrets からデプロイ時に同期）

## 構成
src/index.ts（ルーティング）, src/line.ts（Webhook 処理・プロフィール）, src/group.ts（グループのチャンネル作成・対応・メンバープロフィール）, src/slack.ts（Slack API・投稿・スレッド）, src/format.ts（本文整形）, src/crypto.ts（HMAC・定数時間比較）, src/kv.ts, src/types.ts, src/env.ts。
test/ は vitest。fetch と KV はモック。
