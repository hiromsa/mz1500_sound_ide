# 仕様ドキュメント索引

`docs/specification/` 配下の機能別仕様ドキュメントの一覧。新しいドキュメントを追加した際は本索引も必ず更新すること。

| ドキュメント | 内容 |
|---|---|
| [ui.md](./ui.md) | UI 仕様 (コンポーネント構成・パラメータ・デザイン仕様・キーバインド等) |
| [mml_reference.md](./mml_reference.md) | MML リファレンス (文法・コマンド仕様) |
| [noise_channel.md](./noise_channel.md) | DCSG ノイズチャンネル総合仕様 (@WN/@IN・P3/P6 同期・LFSR・ドライバ実装) |
| [mcp-browser-debug.md](./mcp-browser-debug.md) | MCP による自動ブラウザ操作 & デバッグ環境 (chrome-devtools-mcp) |
| [web_core_port.md](./web_core_port.md) | C# 版コアの Web (TypeScript) への移植アーキテクチャ・フォルダ構成・対応表 |
| [quickdisk_export.md](./quickdisk_export.md) | QuickDisk (.qdf) エクスポートの形式仕様・実装契約 |
| [mp4_export.md](./mp4_export.md) | MP4 動画エクスポート (横スクロールピアノロール＋48kHz音声) の仕様・実装契約 |
| [partial_playback.md](./partial_playback.md) | 部分再生 (キャレット位置から / 選択範囲のみ) の設計 (MmlMap 時間情報・範囲解決・プリシーク) |
| [ci_deploy.md](./ci_deploy.md) | CI/CD (GitHub Actions による GitHub Pages 自動デプロイ) |
| [work_tracks_and_transform_handoff.md](./work_tracks_and_transform_handoff.md) | ワークトラック (W1-W99) & MML TRANSFORM / MIDI IMPORT の実装引継ぎ仕様書 |
