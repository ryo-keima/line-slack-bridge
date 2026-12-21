# line-slack-bridge

KNOXIA の LINE 公式アカウント（Messaging API）に届いたメッセージを、Slack のチャンネル（`#line-inbox`）へ転送する Cloudflare Worker です。

- 転送は一方向（LINE → Slack）です。LINE への自動返信・送信は一切しません（LINE の送信 API を呼びません）。返信は LINE Official Account Manager のチャット（手動）で行います。
- 設計の詳細は [docs/DESIGN.md](docs/DESIGN.md) を参照してください。

## 仕組み

```
LINE ユーザー ─▶ LINE 公式アカウント ──(Webhook)──▶ POST /line/webhook ─(chat.postMessage)─▶ Slack #line-inbox
                                                          │
                                                   KV（重複防止・プロフィール・スレッド）
```

| エンドポイント | 用途 |
| --- | --- |
| `POST /line/webhook` | LINE Webhook を受け取り Slack へ転送 |
| `GET /health` | ヘルスチェック（`ok`） |

- 表示: `表示名（LINE）` として、LINE のプロフィール画像つきで投稿します。プロフィールが取れないときは userId を名前にします。
- スレッド: 送信者ごと・日本時間の日ごとに、最初のメッセージを親にして、以降は同じスレッドへ返信します。
- 対応するメッセージ: テキスト、スタンプ、画像、動画、音声、ファイル、位置情報（その他は「（◯◯が届きました）」）。友だち追加・ブロックも通知します。
- 1 対 1 のトークのみ転送します。グループ・複数人トークはログを残して無視します。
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

必要なスコープは `chat:write` と `chat:write.customize`（送り主の名前・アイコンで投稿するため）です。Events API は使いません。

### 3. LINE の値を用意する

LINE Developers コンソールの Messaging API チャネルで次を控えます。

- チャネルシークレット（チャネル基本設定）
- チャネルアクセストークン（長期）（Messaging API 設定で発行。送信者のプロフィール取得にだけ使います）

### 4. GitHub にシークレットを登録する

Settings > Secrets and variables > Actions に次の 5 つを登録します。

| 名前 | 値 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare の API トークン（テンプレート「Edit Cloudflare Workers」から作成） |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare のアカウント ID |
| `LINE_CHANNEL_SECRET` | 手順 3 のチャネルシークレット |
| `LINE_CHANNEL_ACCESS_TOKEN` | 手順 3 のチャネルアクセストークン |
| `SLACK_BOT_TOKEN` | 手順 2 の `xoxb-...` |

Settings > Environments に `production` を作ります。Required reviewers を設定すると、デプロイを承認制にできます。

### 5. デプロイする

手順 1・2 の `wrangler.toml` の変更を `main` にマージすると、Actions がテスト → デプロイ → シークレット同期を行います（Actions 画面から Deploy を手動実行も可）。`https://line-slack-bridge.<subdomain>.workers.dev/health` が `ok` を返すことを確認します。

### 6. LINE に Webhook URL を登録する

1. LINE Developers コンソール > Messaging API 設定 > Webhook URL に `https://line-slack-bridge.<subdomain>.workers.dev/line/webhook` を入力して更新します。
2. 「検証」を押し、成功（200）になることを確認します。
3. 「Webhookの利用」をオンにします。
4. LINE Official Account Manager > 設定 > 応答設定 で、Webhook をオンにします。あいさつメッセージ・応答メッセージで意図しない自動返信が出ないかも、あわせて確認してください。

### 7. 動作確認

1. 公式アカウントを友だち追加した LINE から、テキストを送ります。`#line-inbox` に `表示名（LINE）` として届くことを確認します。
2. 続けて送ったメッセージが、同じスレッドに返信として付くことを確認します。
3. 問題があれば Cloudflare ダッシュボードの Worker のログ（または `npx wrangler tail`）を確認します。

## GitHub Actions

- Pull Request と `main` への push で CI（`npm run typecheck`・`npm test`）が走ります（`.github/workflows/ci.yml`）。
- `main` への push で本番にデプロイします（`.github/workflows/deploy.yml`）。デプロイ時に 3 つの Worker シークレットを GitHub から同期するため、シークレットを変えるときは GitHub 側の値を更新して Deploy を再実行します。

## 開発

```bash
npm test         # vitest
npm run typecheck
npm run dev      # wrangler dev（.dev.vars.example を .dev.vars にコピーして値を入れる。.dev.vars は git 管理外）
```

## 制限事項

- LINE への返信は転送しません。Slack から LINE へは送れません（LINE 側で手動返信します）。
- 画像・動画・音声・ファイルの実体は転送せず、「（画像が届きました）」のように種別だけを通知します。
- グループ・複数人トークは転送しません。
- メッセージの取り消し（unsend）や編集は転送しません。
- 重複防止とスレッドの親投稿は KV を使うベストエフォートです。KV の結果整合性や同時着信により、まれに重複や親投稿の二重化が起こる可能性があります。
- Slack への投稿に失敗した場合は `console.error` に記録するだけで、再試行しません（LINE の再送は重複防止で吸収されます）。
