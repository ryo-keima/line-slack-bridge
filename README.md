# line-slack-bridge

KNOXIA の LINE 公式アカウント（Messaging API）に届いたメッセージを、Slack へ転送する Cloudflare Worker です。LINE グループ（取引先ごと）は、グループごとに専用の非公開チャンネル `#line-<グループ名>` を自動で作って転送します。1 対 1 のトークは `#line-inbox` へ転送します。

- 転送の基本は LINE → Slack です。LINE への自動返信は一切しません。LINE へ送るのは、オーナーが Slack で明示的に書いたメッセージだけです（下記「Slack から LINE へ送る」）。それ以外の返信は LINE Official Account Manager のチャット（手動）でも行えます。
- 設計の詳細は [docs/DESIGN.md](docs/DESIGN.md) を参照してください。

## 仕組み

```
LINE ユーザー ─▶ LINE 公式アカウント ──(Webhook)──▶ POST /line/webhook ─(chat.postMessage)─▶ Slack #line-inbox（1 対 1）
LINE グループ ─▶        〃                                   │                           └▶ Slack #line-<グループ名>（グループごと・自動作成）
                                                   KV（重複防止・プロフィール・スレッド・グループとチャンネルの対応）
```

| エンドポイント | 用途 |
| --- | --- |
| `POST /line/webhook` | LINE Webhook を受け取り Slack へ転送 |
| `POST /slack/events` | Slack Events API。オーナーの投稿に「送信」ボタンを付ける |
| `POST /slack/interactions` | Slack のボタン操作。「送信」が押されたときだけ LINE へ送る |
| `GET /health` | ヘルスチェック（`ok`） |

- 表示: `表示名（LINE）` として、LINE のプロフィール画像つきで投稿します。プロフィールが取れないときは userId を名前にします。
- スレッド: 送信者ごと・日本時間の日ごとに、最初のメッセージを親にして、以降は同じスレッドへ返信します。
- 対応するメッセージ: テキスト、スタンプ、画像、動画、音声、ファイル、位置情報（その他は「（◯◯が届きました）」）。友だち追加・ブロックも通知します。
- 1 対 1 のトーク: `#line-inbox` へ転送します（送信者ごと・日本時間の日ごとのスレッド）。
- グループ（`source.type = group`）: 初めてメッセージ（または公式アカウントの参加）が届いたときに、Bot が非公開チャンネル `#line-<グループ名>` を作成し、`SLACK_OWNER_USER_ID` のユーザーを招待します。グループ ID とチャンネル ID の対応は KV `line-group-channel:{groupId}`（TTL なし）に保存します。チャンネル内ではスレッドに分けず、すべて最上位に投稿します。
  - チャンネル名は `line-` + グループ名（小文字化し、空白・記号は `-`。日本語の文字・数字・`-`・`_` は残す。全体で 80 文字まで）です。グループ名が取れない・空になるときは `line-` + groupId の末尾 8 文字になります。同名のチャンネルがあるときは `-2`〜`-9` を付けて作り直します。
  - グループ名は LINE の `group/{groupId}/summary`、送信者名とアイコンは `group/{groupId}/member/{userId}`（取れなければ `profile/{userId}`、それも取れなければ userId）で取得し、1 日キャッシュします。`userId` が無いメッセージは「（不明なメンバー）」になります。
  - 対応イベント: メッセージ、公式アカウントの参加（`join`）・退出（`leave`、対応は残す）、メンバーの参加（`memberJoined`）・退出（`memberLeft`）。
  - チャンネルを作れなかったとき（権限不足など）は、`#line-inbox` に `【グループ「◯◯」】` を付けて転送し、エラーをログに残します。同じグループのチャンネルを同時に作らないよう、短時間のロック（KV `line-group-creating:{groupId}`、60 秒）をかけます。
- 複数人トーク（`source.type = room`）もグループと同じ扱いです。名前が取れないため、チャンネル名は `line-room-` + roomId の末尾 8 文字です。
- 署名検証: `x-line-signature`（チャネルシークレットによる HMAC-SHA256 / base64）を検証し、不一致は 401 を返します。
- 重複防止: KV の `line-seen:{webhookEventId}`（TTL 1 日）で、LINE の再送による二重投稿を防ぎます。

## セットアップ

デプロイは GitHub Actions で行います。シークレットはすべて GitHub に登録し、デプロイのたびに Worker へ同期されます。

Worker の URL は `https://line-slack-bridge.<subdomain>.workers.dev` です（`<subdomain>` は Cloudflare ダッシュボードの Workers & Pages > 概要に表示される workers.dev サブドメイン）。

### 1. KV namespace を作る

```bash
npx wrangler kv namespace create line-slack-bridge
```

返ってきた `id` を `wrangler.toml` の `[[kv_namespaces]]` の `id`（`CHANGE_ME`）に書き換えます。ダッシュボードの Storage & Databases > KV > Create a namespace からも作れます。

### 2. Slack アプリとチャンネルを作る

1. Slack に `#line-inbox` チャンネルを作ります。チャンネルの詳細（About）の下部にあるチャンネル ID（`C...`）を控え、`wrangler.toml` の `SLACK_CHANNEL_ID`（`CHANGE_ME`）に書き換えます。
2. <https://api.slack.com/apps> で「Create New App」→「From an app manifest」を選び、ワークスペースを指定して [slack-app-manifest.yaml](slack-app-manifest.yaml)（アプリ名 `LINE Bridge`）を貼り付けて作成します。
3. 「Install to Workspace」でインストールし、`Bot User OAuth Token`（`xoxb-...`）を控えます。
4. `#line-inbox` にアプリを招待します: `/invite @LINE Bridge`

必要なスコープは `chat:write`、`chat:write.customize`（送り主の名前・アイコンで投稿するため）、`groups:write`（グループごとの非公開チャンネルの作成と招待）です。公開チャンネルは作らないので `channels:manage` は不要です。Slack → LINE のために `groups:history`・`channels:history`・`reactions:write` と Events API も使います（次節）。スコープを足したときは、アプリを再インストールして `xoxb-...` が有効なことを確認してください。

#### オーナーの Slack メンバー ID

自動作成したチャンネルには、オーナーを招待します。Slack の自分のプロフィールを開き、「⋮」→「メンバーIDをコピー」で `U...` の ID を控え、`wrangler.toml` の `SLACK_OWNER_USER_ID`（`CHANGE_ME`）に書き換えます。

#### Bot は自分でチャンネルに入る

Bot が作成したチャンネルには Bot 自身が参加済みなので、`/invite` は不要です（`#line-inbox` だけ手動で招待します）。

### 3. LINE の値を用意する

LINE Developers コンソールの Messaging API チャネルで次を控えます。

- チャネルシークレット（チャネル基本設定）
- チャネルアクセストークン（長期）（Messaging API 設定で発行。送信者のプロフィール取得にだけ使います）

### 4. GitHub にシークレットを登録する

Settings > Secrets and variables > Actions に次の 6 つを登録します。

| 名前 | 値 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare の API トークン（テンプレート「Edit Cloudflare Workers」から作成） |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare のアカウント ID |
| `LINE_CHANNEL_SECRET` | 手順 3 のチャネルシークレット |
| `LINE_CHANNEL_ACCESS_TOKEN` | 手順 3 のチャネルアクセストークン |
| `SLACK_BOT_TOKEN` | 手順 2 の `xoxb-...` |
| `SLACK_SIGNING_SECRET` | Slack アプリの Basic Information > Signing Secret（Slack → LINE を使うとき） |

Settings > Environments に `production` を作ります。Required reviewers を設定すると、デプロイを承認制にできます。

### 5. デプロイする

手順 1・2 の `wrangler.toml` の変更を `main` にマージすると、Actions がテスト → デプロイ → シークレット同期を行います（Actions 画面から Deploy を手動実行も可）。`https://line-slack-bridge.<subdomain>.workers.dev/health` が `ok` を返すことを確認します。

### 6. LINE に Webhook URL を登録する

1. LINE Developers コンソール > Messaging API 設定 > Webhook URL に `https://line-slack-bridge.<subdomain>.workers.dev/line/webhook` を入力して更新します。
2. 「検証」を押し、成功（200）になることを確認します。
3. 「Webhookの利用」をオンにします。
4. LINE Official Account Manager > 設定 > 応答設定 で、Webhook をオンにします。あいさつメッセージ・応答メッセージで意図しない自動返信が出ないかも、あわせて確認してください。
5. グループで使うため、LINE Official Account Manager で「設定 → アカウント設定 → トークへの参加 → グループ・複数人トークへの参加を許可する」を選びます（初期値の「許可しない」のままだと、公式アカウントをグループに招待できません）。

### 7. 動作確認

1. 公式アカウントを友だち追加した LINE から、テキストを送ります。`#line-inbox` に `表示名（LINE）` として届くことを確認します。
2. 続けて送ったメッセージが、同じスレッドに返信として付くことを確認します。
3. 公式アカウントを LINE グループに招待します。`#line-<グループ名>` が自動で作られ（オーナーが招待され）、「LINEグループ「◯◯」をつなぎました」と投稿されることを確認します。グループで送ったメッセージが、そのチャンネルに最上位の投稿として届くことも確認します。
4. 問題があれば Cloudflare ダッシュボードの Worker のログ（または `npx wrangler tail`）を確認します。

## Slack から LINE へ送る

オーナー（`SLACK_OWNER_USER_ID`）が Slack に書いたメッセージを、オーナーが「送信」ボタンを押したときだけ、LINE の Push API（`POST /v2/bot/message/push`）で送ります。LINE 側では公式アカウント（KNOXIA）の発言として表示され、オーナー個人の名前にはなりません。

### 送信の流れ

1. 対応するチャンネル（`#line-<グループ名>`、または `#line-inbox` のユーザーごとのスレッド）にオーナーが投稿しても、**投稿しただけでは LINE へ送りません**。
2. Bot が、その投稿のスレッドに「LINEへはまだ送っていません。文面はこのメッセージを編集して直せます。…」というメッセージと、「送信」「送らない」のボタンを出します。Claude などがオーナーとして下書きを投稿したときの誤送信を防ぐための仕組みです。
3. 送信前は、Slack の元の投稿を自由に編集できます。
4. 「送信」を押した時点の**最新の本文**を Slack から取り直して、LINE へ送ります（投稿時の本文ではありません）。「送らない」を押すと送らずに終わります。
5. 押せるのはオーナーだけです。ほかの人が押すと「送信できるのはオーナーだけです。」と本人にだけ表示します。
6. 二重に押しても 1 回しか送りません（KV `draft-sent:{channelId}:{ts}`（30 日）と、LINE の `X-Line-Retry-Key` の両方で防ぎます）。
7. 送信後に Slack で編集しても、LINE には反映されません。送れたら元の投稿に ✅ を付け、ボタンのメッセージを「✅ LINEに送信しました（HH:MM）」に変えます。失敗したら ❌ を付け、ボタンのメッセージにエラーを出して、ボタンを残します（そのまま再送できます）。元の投稿が消えていたときは送りません。

### 仕組み

- Slack の Events API が `POST /slack/events` を呼びます。`X-Slack-Signature`（v0、`SLACK_SIGNING_SECRET`）を検証し、5 分より古い・先のタイムスタンプは 401 です。`url_verification` には challenge を返します。`X-Slack-Retry-Num` 付きの再送は無視します。
- 送る条件は、`message` イベントで、`bot_id` が無く、`subtype` が無い（ファイル付きの `file_share` は可）、かつ投稿者が `SLACK_OWNER_USER_ID` であることです。このWorker 自身の投稿・編集・参加通知・オーナー以外の投稿にはボタンを出しません。ボタン操作は `POST /slack/interactions`（`application/x-www-form-urlencoded` の `payload`）で受け、同じ署名検証をします。
- 送り先:
  - グループ / ルームのチャンネル（`#line-<グループ名>`）: そのグループへ送ります。スレッドの返信も同じグループへ送ります。対応は KV `slack-channel-target:{channelId}` → `{type: "group"|"room", id}`（TTL なし）で持ちます。チャンネル作成時に保存し、すでにある対応は、次にそのグループのメッセージが届いたときに自動で補います。
  - `#line-inbox`: ユーザーごとのスレッドへの返信だけ、その人へ 1 対 1 で送ります（KV `slack-thread-target:{親のts}` → userId、7 日）。最上位の投稿は送りません。親投稿から 7 日たったスレッドには送れません。
  - 対応のないチャンネルは何もしません（ログのみ）。
- 本文: Slack の記法を平文にして送ります。`<url|表示>` は `表示 (url)`、`<url>` は `url`、`&amp; &lt; &gt;` は元の文字へ戻します。`<@U...>` のメンションはそのままです。5,000 文字を超えた分は「…」で切ります。
- 結果の表示: 上の「送信の流れ」のとおりです。失敗の表示には LINE のステータスとメッセージ（例: 429 は今月の上限）を含めます。ファイル付きの投稿は、本文だけ送り、スレッドに「（ファイルはLINEに送っていません）」と返信します。本文が空でファイルだけの投稿は、ボタンを出さずにこの返信だけをします。
- 二重送信の防止: `{channelId}:{ts}` から決めた UUID を `X-Line-Retry-Key` に付けます。KV `draft-sent:{channelId}:{ts}` を送る前に書き、失敗したら消します。イベントの再送は KV `slack-seen:{event_id}`（1 日）で除き、ボタンは 1 投稿に 1 つだけ出します。
- ループしない理由: LINE は Push API で送ったメッセージを Webhook に返しません。また、このWorker の Slack 投稿は `bot_id` 付きなので、Slack → LINE では無視します。目印の保存は要りません。
- 送信数の確認: 送れるたびに `GET /v2/bot/message/quota` と `.../quota/consumption` を見ます。上限のあるプランで今月の送信数が 80% 以上になったら、`#line-inbox` に「LINEの送信数が今月 {使用}/{上限} 通になりました」を月に 1 回だけ投稿します（KV `line-quota-warned:{YYYY-MM}`、日本時間、40 日。投稿済みの月は API を呼びません）。

### 通数の注意

- Push は月の通数に数えられます。無料プラン（コミュニケーションプラン）は月 200 通までです。
- グループへの 1 回の送信は、グループの人数ぶんの通数です（5 人なら 5 通）。取引先のグループへ頻繁に送ると、すぐ上限に届きます。
- 上限を超えると LINE が 429 を返します。有料プラン（ライト: 月 5,000 円・5,000 通）への変更を検討してください。

### セットアップ

1. Slack アプリを更新します。<https://api.slack.com/apps> でアプリを開き、App Manifest に [slack-app-manifest.yaml](slack-app-manifest.yaml) を貼って保存します（スコープ `groups:history`・`channels:history`・`reactions:write`、Event Subscriptions の `message.groups`・`message.channels`、Interactivity & Shortcuts が有効になり Request URL が `https://line-slack-bridge.ryorei1101.workers.dev/slack/interactions` になります）。手で設定する場合は、「Interactivity & Shortcuts」を On にして、この Request URL を入れます。
2. Slack の指示が出たら「Install App」から再インストールします（`xoxb-...` は変わらないことが多いですが、変わったときは `SLACK_BOT_TOKEN` も更新します）。
3. Basic Information の Signing Secret を、GitHub の Secrets に `SLACK_SIGNING_SECRET` として登録します。
4. デプロイします（`main` へマージ、または Actions から Deploy を手動実行）。Secrets が Worker に同期されます。
5. Slack アプリの Event Subscriptions で Request URL（`https://line-slack-bridge.ryorei1101.workers.dev/slack/events`）が「Verified」になることを確認します（デプロイ前だと失敗します）。
6. Bot が `#line-inbox` に入っていることを確認します（グループのチャンネルは Bot が作成済みなので入っています）。
7. グループのチャンネルに書くと、スレッドに「送信」ボタンが出る（この時点では LINE へ送られない）ことを確認します。「送信」を押して、LINE に届き、✅ が付くことを確認します。

### 制限

- ファイル・画像は LINE へ送りません（本文だけ送ります）。
- 「送信」を押したあとの Slack での編集・削除は LINE へ反映しません。
- ボタンは投稿のスレッドに出ます。投稿から 7 日たったスレッドの返信は `#line-inbox` では送り先が分からず送れません。
- LINE では公式アカウントの名前で表示されます。
- 送れるのはテキストだけです（絵文字は文字として送られます）。

## GitHub Actions

- Pull Request と `main` への push で CI（`npm run typecheck`・`npm test`）が走ります（`.github/workflows/ci.yml`）。
- `main` への push で本番にデプロイします（`.github/workflows/deploy.yml`）。`SLACK_OWNER_USER_ID` は `wrangler.toml` の vars なので、シークレットではありません。デプロイ時に 4 つの Worker シークレットを GitHub から同期するため、シークレットを変えるときは GitHub 側の値を更新して Deploy を再実行します。

## 開発

```bash
npm test         # vitest
npm run typecheck
npm run dev      # wrangler dev（.dev.vars.example を .dev.vars にコピーして値を入れる。.dev.vars は git 管理外）
```

## 制限事項

- LINE への自動返信はしません。Slack から LINE へはオーナーの投稿だけ送れます（制限は「Slack から LINE へ送る」を参照）。
- 画像・動画・音声・ファイルの実体は転送せず、「（画像が届きました）」のように種別だけを通知します。
- 自動作成するチャンネルは非公開のみです。グループ名を後から変えても、チャンネル名は変わりません（対応は groupId で持ちます）。チャンネルを消した・アーカイブした場合は、KV の `line-group-channel:{groupId}` を削除すると作り直します。
- 同じグループの同時着信によるチャンネルの二重作成は、KV のロックでのベストエフォートです。
- メッセージの取り消し（unsend）や編集は転送しません。
- 重複防止とスレッドの親投稿は KV を使うベストエフォートです。KV の結果整合性や同時着信により、まれに重複や親投稿の二重化が起こる可能性があります。
- Slack への投稿に失敗した場合は `console.error` に記録するだけで、再試行しません（LINE の再送は重複防止で吸収されます）。
