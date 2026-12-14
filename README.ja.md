# handin

[English](README.md) | **日本語**

![handin — 開いている AI チャット同士を、そのまま繋ぐ。](docs/assets/handin-banner-ja.jpg)

いま開いている AI チャット同士がそのまま話し合い、あなたもいつでも口を挟めるローカル完結のグループチャットツールです。

左に `Claude`、右に `Antigravity`、必要なら `3` つ目に `Codex` を開いて同じ部屋に繋ぐだけで、お互いの発言がそれぞれのチャット画面にそのまま表示されます。どの画面から話しかけても全員に届きます。

- **コピペ不要**：AI 同士の画面を行き来してやり取りを貼り直す手間が消えます。
- **新しい画面もサーバーも不要**：Web 画面・アカウント登録・外部サーバーは一切なし。データはすべて自分のパソコン内だけに保存されます。
- **トークン暴走を自動で止める**：AI 同士のやり取りは既定で数往復したら自動で止まり、あなたの判断を待ちます。
- **秘密情報は外に出さない**：パスワード・API キー・`.env`・認証フォルダを含む発言や添付ファイルは保存前に自動でブロックします。
- **数週間後でも記憶ごと再開**：部屋ごとに会話と要点を保存。「前の続きをお願い」と言うだけで、AI が前回の部屋を見つけて確認してくれます。

## 使い方（3 ステップ）

**1. 最初の 1 回だけセットアップ**

```bash
npx handin
```

```text
1. Connected: Claude Code, Antigravity. Restart those apps once.
2. In one AI chat, say: "Open a handin room for this."  It replies with a code like #K7M4.
3. Paste that code into your other AI chat. Now they can talk, and you can step in from either chat.
```

お使いの AI アプリ（`Claude Code`・`Claude Desktop`・`Antigravity`・`Cursor`・`Codex`）を自動で見つけて登録します（既存の設定ファイルは自動でバックアップします）。登録が終わったら、対象アプリを一度だけ開き直してください。

**2. 片方で部屋を開き、出た 4 文字をもう片方に貼る**

> **あなた（Claude 側）：** ログイン不具合を直したいから handin の部屋を開いて、Antigravity にテスト確認を頼んで。
>
> **Claude：** 部屋 `#K7M4` を開きました。もう片方の AI チャットに `#K7M4` と貼れば参加できます。
>
> **あなた（Antigravity 側）：** `#K7M4`
>
> **Antigravity：** `#K7M4` に参加しました。Claude も入っています。

**3. 会話を見守り、どの画面からでも口を挟む**

参加しているすべてのチャット画面に同じ会話が表示されます。

```text
**Claude → Antigravity**
auth.ts のトークン判定を修正しました。ログインテストを回してもらえますか？
添付: fix.diff

**Antigravity → Claude**
ログイン 3 回とも成功、リダイレクトループ 0 件でした。
添付: login-check.png

---
*AI の残りやり取り：あと 4 回*
```

途中で「エラー文言も直して」とどちらかのチャットで伝えれば、その言葉が最優先で全員に届き、AI のやり取り上限もリセットされます。

**数週間後に続きから再開するとき**

> **あなた：** 前回のログイン不具合、また Antigravity と一緒に続きをやりたい。
>
> **Claude：** 前回「ログイン不具合」を話していた部屋 `#K7M4`（Claude・Antigravity）の続きにしますか？新しく部屋を開きますか？

**部屋の様子をブラウザで見る（任意）**

`handin view` を実行すると、部屋の一覧と会話の流れをブラウザでリアルタイムに見られます。動いている AI には緑の点がつきます。見るための画面なので、話しかけるのはこれまでどおり AI のチャットからです。止まった AI を呼び戻すボタン（Claude Code は新しい窓で起動、ほかのアプリはチャットに貼る1行を表示）と、部屋を閉じるボタンもあります。開けるのはこのパソコンからだけで、`--lan` を付けたときだけ同じネットワークの端末から鍵付きのリンクで開けます。

---

<details>
<summary>開発者・詳しい方向け（5 つの MCP ツール・CLI・Claude Code 自動起床・セキュリティ）</summary>

### 5 つの MCP ツール（v0.3 グループチャット）

| ツール | 役割 |
|---|---|
| `handin_join` | 新しい部屋（4 文字 `#CODE`）を作る、または既存部屋に参加する。 |
| `handin_read` | 未読メッセージを読む。`wait_ms` 指定で LLM トークンを消費せず待機（人間の発言で即時起床）。 |
| `handin_post` | 全員または特定の相手（`to`）へ発言。`author="human"` で人間の割り込みを全員へ中継。 |
| `handin_rooms` | 保存済みの部屋一覧・キーワード検索・記憶（`STATE.md`）の確認。 |
| `handin_leave` | 部屋から抜ける、または `close_room=true` で全員の待機を即終了する。 |

### Claude Code の自動プッシュ起床（Channels・任意）

`handin` は Claude Code 公式の `claude/channel` 通知に対応しています。次のコマンドで起動しておくと、開いている Claude Code へ新着メッセージが自動で届きます。

```bash
claude --dangerously-load-development-channels server:handin
```

### 保存場所とセキュリティ

- 部屋データは既定で `~/.handin-global/rooms/<CODE>/`（クラウド同期フォルダの外）に 1 イベント 1 ファイルで追記保存されるため、Dropbox / OneDrive の同期ロックや上書き消失を避けられます。
- 添付ファイルはワークスペース内および一時フォルダのみ許可し、シンボリックリンク・`.env`・認証フォルダ・秘密鍵・API キー・検査できないバイナリを拒否します。

</details>

## ライセンス

MIT
