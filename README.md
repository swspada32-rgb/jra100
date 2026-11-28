# JRA100点

JRAの出走馬を19項目・100点で独立評価し、三連複1-3-7の買い目と見送り判定を表示する個人用アプリです。

## GitHub Pages で公開

公開URLは通常 `https://swspada32-rgb.github.io/jra100/` です。公開後の正式なURLは、GitHub リポジトリの **Settings → Pages → Visit site** で確認できます。

1. GitHubでリポジトリを開き、上部の **Settings** を押します。
2. 左側の **Pages** を押し、**Build and deployment → Source** で **GitHub Actions** を選びます。
3. 上部の **Actions → Deploy to GitHub Pages → Run workflow** を押し、`main` を選んでもう一度 **Run workflow** を押します。
4. 実行結果に緑のチェックが付いたら **Settings → Pages → Visit site** を押します。

非公開リポジトリで Pages を利用できるかは GitHub のプランによります。設定画面の案内を確認してください。公開されるサイトには、端末の API キーや保存済みレースは含まれません。

## iPhone に追加する

1. 公開URLを iPhone の **Safari** で開きます。
2. **共有**（四角から上向きの矢印）→ **ホーム画面に追加** を押します。
3. **Webアプリとして開く** が表示されたらオンにして、右上の **追加** を押します。
4. ホーム画面の **JRA100点** アイコンから開き、⚙️ **設定** で Gemini API キーを入力して **設定を保存** を押します。Safari で入力済みでも、ホーム画面から開いたアプリで設定してください。

初回はオンラインで開いてください。保存済みレースの閲覧・採点・買い目確認はオフラインでも使えます。新しいレースの自動取得には通信が必要です。「更新があります」が表示されたら **再読み込み** を押してください。

## Gemini API キーを取得する

1. [Google AI Studio の API キー画面](https://aistudio.google.com/apikey) を開き、Google アカウントでログインします。
2. **API キーを作成** を押し、利用するプロジェクトを選択します。
3. 作成されたキーをコピーし、ホーム画面から開いたアプリの ⚙️ **設定** に貼り付けます。

予想データは端末に保存されます。端末の移行時は ⚙️ **設定 → 書き出し（JSON）** で保存し、移行先で **読み込み** を押します。

## ローカルで動かす

Node.js 22 と npm を使用します。

```sh
npm ci
npm test
npm run build
npm run preview
```

オフライン動作と更新通知は `npm run preview` の本番ビルドで確認できます。
