# line-slack-bridge 設計

KNOXIA の LINE 公式アカウント（Messaging API）に届いたメッセージを Slack に転送する（1 対 1 は #line-inbox、グループは #line-<グループ名> を自動作成） Cloudflare Worker。主に LINE → Slack。LINE への自動返信はしない。LINE へ送るのは、オーナー（SLACK_OWNER_USER_ID）が Slack に書いたメッセージだけ（下記「Slack → LINE」）。

## エンドポイント
- POST /line/webhook … LINE Webhook
- POST /slack/events … Slack Events API（オーナーの投稿に「送信」ボタンを付ける）
- POST /slack/interactions … Slack のボタン操作（「送信」で LINE へ送る）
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
- secrets: LINE_CHANNEL_SECRET, LINE_CHANNEL_ACCESS_TOKEN, SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET（GitHub Secrets からデプロイ時に同期）

## Slack → LINE
- 方針: 投稿しただけでは送らない。Claude がオーナーとして下書きを投稿しても誤送信しないため、ボタンを押したときだけ送る。
- 投稿時（`/slack/events`）: 対象のメッセージで宛先が決まれば、そのスレッド（`thread_ts ?? ts`）に Bot が「まだ送っていません」の案内とボタン `送信`（`line_send`、primary）・`送らない`（`line_discard`）を投稿。ボタンの value は `{"c": channel, "ts": ts, "t": thread_ts}`。KV `draft-button:{channel}:{ts}` = ボタンの ts（7 日）。本文が空でファイルだけの投稿はボタンを出さず、ファイル通知だけ返す。
- ボタン操作（`/slack/interactions`）: `X-Slack-Signature` を生の本文で検証（401）。すぐ 200 を返し、処理は `waitUntil`。`payload.user.id` がオーナー以外なら `chat.postEphemeral` で「送信できるのはオーナーだけです。」を出して終了。
- 送る: KV `draft-sent:{c}:{ts}`（30 日）があれば何もしない。なければ先に書く。`conversations.history`（最上位）または `conversations.replies`（スレッド内。親も返るので `ts` 一致で選ぶ）で最新の本文を取り直し、宛先を `resolveTarget` で再解決して Push（`X-Line-Retry-Key` は `{c}:{ts}` から作る UUID）。元の投稿が無ければ送らずキーを消す。成功は元の投稿に ✅、ボタンの投稿を「✅ LINEに送信しました（HH:MM）…」に更新。失敗はキーを消し、❌ とエラー表示でボタンを残して再送できるようにする。送信後の編集は LINE に反映しない。
- 設定: Slack アプリの Interactivity を有効にし、Request URL を `/slack/interactions` にする（`slack-app-manifest.yaml` の `settings.interactivity`）。
- `POST /slack/events`: `X-Slack-Signature`（v0、SLACK_SIGNING_SECRET、±5 分）を検証。url_verification は challenge を返す。`X-Slack-Retry-Num` は無視。
- 対象: `message` で `bot_id` なし・`subtype` なし（`file_share` / `thread_broadcast` は可）・投稿者が SLACK_OWNER_USER_ID。
- 宛先: グループのチャンネルは KV `slack-channel-target:{channelId}` = `{type, id}`（TTL なし。チャンネル作成時に保存、既存の対応は LINE → Slack の処理で自己修復）。#line-inbox はスレッド返信のみ、KV `slack-thread-target:{親ts}` = userId（7 日。親投稿時に保存）。それ以外は無視。
- 送信: `POST /v2/bot/message/push`、`X-Line-Retry-Key` は `{channel}:{ts}` の SHA-256 から作る UUID。409 は成功扱い。イベントの重複防止は KV `slack-seen:{event_id}`（1 日）。本文は mrkdwn を平文化（5000 文字まで）。
- 結果: 成功は `white_check_mark`、失敗は `x` ＋ ボタンの投稿にステータス（ボタンは残す）。ファイル付きは本文だけ送り、スレッドに通知。
- ループ防止: LINE は Push を Webhook に返さず、Worker の Slack 投稿は bot_id 付きで無視されるため、目印は不要。
- 送信数: 成功のたびに quota / consumption を取得し、上限ありで 80% 以上なら #line-inbox に月 1 回（KV `line-quota-warned:{YYYY-MM}`、JST、40 日）通知。

## 構成
src/index.ts（ルーティング）, src/line.ts（Webhook 処理・プロフィール）, src/group.ts（グループのチャンネル作成・対応・メンバープロフィール）, src/slack.ts（Slack API・投稿・スレッド）, src/slack-events.ts（Slack → LINE の受け口・ボタンの投稿・送り先の解決）, src/slack-interactions.ts（ボタン操作・最新本文の取得・送信）, src/line-send.ts（LINE Push・送信数の警告）, src/format.ts（本文整形）, src/crypto.ts（HMAC・定数時間比較）, src/kv.ts, src/types.ts, src/env.ts。
test/ は vitest。fetch と KV はモック。
