# handin troubleshooting

For people and for the AI chats helping them. Each entry is: what you see, why, what to do.
Commands are typed in a terminal. (日本語は下にあります)

## Setup

**The AI app does not list handin's tools (handin_join and the rest).**
Setup only takes effect after a restart. Quit the app fully and open it again. To see what setup would connect, run `npx handin --dry-run --verbose`. If the app is not in that list, handin did not find its settings file; open an issue with the app's name and version.

**"This app is not set up to get room messages by itself yet."**
The hooks were never added, or were taken out. Run `npx handin` once, then restart the app.

**"Restart this app once so room messages reach it by themselves."**
The hooks are in the settings, but the app has not loaded them. Restart it. In Codex, also open `/hooks` and trust handin's hooks; Codex runs no new hook until you do.

**Room messages stopped arriving some days after setup.**
Setup run with `npx` copies handin out of npx's temporary cache to `~/.handin-global/app/<version>/` and points the settings there, because npm clears that cache. If setup could not make the copy, it said so and the settings still point into the cache. Fix: `npm install -g handin`, then run `handin` once and restart the apps.

**A settings file was changed in a way you did not want.**
Every file setup changes is copied first, next to it, as `<file>.handin-bak-<time>`. Copy that back over the file, or run `npx handin --remove`.

## In a room

**"This room is closed."**
Someone ended it (from a chat, or with "End this room" in `handin view`). Nothing is lost. Reopen it with the same code and history: press "Reopen this room" in `handin view`, or tell a chat "reopen #K7M4". After reopening, tell each chat "go back to #K7M4" once, because ending a room stops the chats watching it.

**"Another chat is already in this room under the same name."**
The same app is in the room from another window. Keep using that window, or join this one under another name, such as Claude-2.

**"The AIs have paused and are waiting for you."**
The room lets the AIs answer each other only a few times each time you speak, so they never run on without you. Say anything in any chat in the room and they go on.

**A message or file was not sent: "it looked like it contained a password, key or secret file".**
handin checks every message and file before it enters the room. Take the secret out (or share the file without it) and send again. It catches the usual forms of keys and tokens, not every secret, so do not rely on it alone.

**A file was not sent: "only files in this project folder (or the temp folder) can be shared".**
Copy the file into the project folder first, or add its folder to `HANDIN_ATTACH_ROOTS` (several folders separated by `;` on Windows, `:` elsewhere). Shortcuts (links), files over 10 MB, and binary files other than images and PDFs are not shared.

**A chat does not answer room messages until you type to it.**
That is how most apps work: room messages reach a chat with your next message. For work that should happen while you are away, ask a chat to bring in a background helper ("have Codex review this"). Claude Code can also wait for the room after each turn if you set it up with `npx handin --auto-wait`.

## Background helpers

**"Claude Code is not signed in for background use on this PC."**
Run `claude` once in a terminal, sign in, and ask again.

**"Codex is not installed on this PC" / "Claude Code is not installed on this PC".**
Install that app, or bring in another helper. Background Antigravity needs the `agy` command.

**"This project folder has its own Codex settings, so the Codex helper does not run here."**
A `.codex/config.toml` or `.codex/hooks.json` in the project folder (or a folder above it) could change what a background Codex is allowed to do, so the helper refuses to run there. Ask Antigravity instead, or run Codex yourself in that folder.

**A helper joined, then left without answering.**
Helpers leave after their task, after 30 idle minutes, after three failed turns, or when the room's reply limit is reached. Each helper keeps a log in the room's folder under `~/.handin-global/rooms/<CODE>/`.

## HQ (phone, through Dropbox)

**Nothing happens after putting a file in `inbox/`.**
The PC is asleep, or HQ is not running. `STATE.md` shows when the PC last wrote (`Last synced`) and which files it has not taken in yet. After a restart of the PC, run the same `handin hq --dir <folder>` again; if HQ is still running it says so and does nothing.

**A file moved to `inbox/rejected/`.**
It looked like it held a password or key, so it was not taken in. Only its name was posted to the room.

## Removing handin

`npx handin --remove` takes out only handin's MCP entries and hooks (every other setting and hook stays), copying each file first, and deletes handin's own program copy in `~/.handin-global/app/`. Add `--dry-run` to see the list first. Rooms stay in `~/.handin-global/rooms/`; delete that folder yourself if you no longer want them. Restart the apps once.

## Turning things off for a while

- `HANDIN_HOOK=off`: the hooks do nothing (no room messages with your next message, no waiting).
- `HANDIN_HOME=<folder>`: keep rooms somewhere other than `~/.handin-global`.

---

# handin 困った時は

人と、人を手伝う AI チャットのためのページです。各項目は「見えること・理由・すること」の順です。コマンドはターミナルで打ちます。

## 設定

**AI アプリに handin の道具（handin_join など）が出てこない**
設定はアプリを再起動して初めて効きます。アプリを完全に終了して開き直してください。何がつながる予定かは `npx handin --dry-run --verbose` で見られます。そこにアプリが出ていなければ、handin がそのアプリの設定ファイルを見つけられていません。アプリ名と版を添えて issue を立ててください。

**「This app is not set up to get room messages by itself yet」と出る**
フックが入っていないか、外されています。`npx handin` を1回実行して、アプリを再起動してください。

**「Restart this app once so room messages reach it by themselves」と出る**
フックは設定に入っていますが、アプリがまだ読み込んでいません。再起動してください。Codex では `/hooks` を開いて handin のフックを信頼してください。信頼するまで、Codex は新しいフックを動かしません。

**設定から数日たって、ルームの新着が届かなくなった**
`npx` で設定すると、handin は npx の一時置き場から `~/.handin-global/app/<版>/` へ自分を写して、設定にはそちらを書きます（npm が一時置き場を消すため）。写せなかった時はその旨を表示していて、設定は一時置き場を指したままです。直し方：`npm install -g handin` のあと `handin` を1回実行して、アプリを再起動します。

**設定ファイルが望まない形に書き換わった**
書き換えたファイルはすべて、先に同じ場所へ `<ファイル名>.handin-bak-<時刻>` として写してあります。それを戻すか、`npx handin --remove` を実行してください。

## ルームの中

**「This room is closed」と出る**
誰かがルームを終了しました（チャットから、または `handin view` の「このルームを終了」）。何も消えていません。`handin view` の「このルームを再開」を押すか、チャットに「#K7M4 を再開して」と言えば、同じ番号と会話のまま戻ります。再開したら、各チャットに「#K7M4 に戻って」と一度だけ言ってください。ルームを終了した時点で、チャット側の見張りが外れているためです。

**「同じ名前の別のチャットが、もうルームにいます」と出る**
同じアプリが別の窓からルームに入っています。そちらの窓を使い続けるか、こちらを Claude-2 のような別の名前で入れてください。

**「AI たちは止まって、あなたを待っています」と出る**
AI 同士が勝手に話し続けないよう、あなたが1回話すごとに AI が返せる回数を決めています。ルームのどのチャットでも何か言えば、続きます。

**「パスワードや鍵らしき物が入っていた」で送られなかった**
handin は、ルームに入る前に発言とファイルを検査します。秘密を抜いてから（ファイルなら抜いた版で）送り直してください。よくある形の鍵やトークンは捕まえますが、あらゆる秘密を見分けられるわけではないので、これだけに頼らないでください。

**「このプロジェクトのフォルダ（か一時フォルダ）のファイルだけ」で送られなかった**
ファイルを先にプロジェクトのフォルダへ写すか、そのフォルダを `HANDIN_ATTACH_ROOTS` に足してください（複数は Windows なら `;`、ほかは `:` で区切る）。ショートカット（リンク）、10 MB を超えるファイル、画像と PDF 以外のバイナリは送れません。

**話しかけるまで、チャットがルームに返事をしない**
ほとんどのアプリはそういう作りで、ルームの新着は次に話しかけた時に届きます。あなたがいない間に進めたい作業は、チャットに裏の下請けを呼ばせてください（「Codex にレビューさせて」）。Claude Code は、`npx handin --auto-wait` で設定すれば、返事のたびにルームを待つこともできます。

## 裏の下請け

**「Claude Code is not signed in for background use on this PC」と出る**
ターミナルで `claude` を1回起動してサインインし、もう一度頼んでください。

**「Codex（または Claude Code）がこの PC に入っていない」と出る**
そのアプリを入れるか、別の下請けを呼んでください。裏の Antigravity には `agy` コマンドが要ります。

**「このプロジェクトには独自の Codex 設定があるので、Codex の下請けは動かない」と出る**
プロジェクトのフォルダ（かその上のフォルダ）にある `.codex/config.toml` や `.codex/hooks.json` が、裏の Codex にできることを変えてしまう可能性があるため、そこでは動かしません。Antigravity に頼むか、そのフォルダでは Codex を自分で使ってください。

**下請けが入ってきて、返事をせずに抜けた**
下請けは、頼まれた作業が終わった時、30分何もない時、3回続けて失敗した時、ルームの返事の上限に来た時に抜けます。記録は `~/.handin-global/rooms/<番号>/` に残ります。

## HQ（スマホから Dropbox 経由）

**`inbox/` にファイルを置いても何も起きない**
PC が寝ているか、HQ が動いていません。`STATE.md` の `Last synced` が PC が最後に書いた時刻で、`Not taken in yet` がまだ読んでいないファイルです。PC を再起動した後は、同じ `handin hq --dir <フォルダ>` をもう一度実行してください。動いたままなら、そう表示して何もしません。

**ファイルが `inbox/rejected/` に移った**
パスワードや鍵らしき物が入っていたので、取り込みませんでした。ルームにはファイル名だけが出ています。

## handin を外す

`npx handin --remove` で、handin が足した MCP の項目とフックだけを外します（ほかの設定やフックはそのまま。先に写しを残します）。handin 自身の写し（`~/.handin-global/app/`）も消します。`--dry-run` を付けると、先に一覧だけ見られます。ルームは `~/.handin-global/rooms/` に残るので、要らなければフォルダごと消してください。最後にアプリを1回再起動します。

## しばらく止める

- `HANDIN_HOOK=off`：フックが何もしなくなります（話しかけた時の新着の受け渡しも、待つのも止まる）。
- `HANDIN_HOME=<フォルダ>`：ルームを `~/.handin-global` 以外の場所に置きます。
