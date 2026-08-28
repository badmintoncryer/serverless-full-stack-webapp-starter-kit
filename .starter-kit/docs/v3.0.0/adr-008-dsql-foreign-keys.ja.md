# ADR-008: Aurora DSQL の外部キー制約の採用

## ステータス

Accepted。本 ADR は ADR-001「Aurora DSQL + Drizzle ORM + カスタムマイグレーションランナー」の外部キーに関する部分
（変換ルールとしての FK 除去、および DSQL の恒常的制約としての「FK なし」）と、ADR-003「oxlint + oxfmt」の
「FK 禁止の権威は `packages/db/src/dsql-compat.ts`」という結果および `FK1`〜`FK8` の回帰スイートを supersede する。

## コンテキスト

Aurora DSQL が外部キー制約に対応した（[ドキュメント公開 2026-08-26](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/working-with-foreign-key-constraints.html)）。

- `CREATE TABLE` は列制約（`REFERENCES`）とテーブル制約（`FOREIGN KEY (...) REFERENCES ...`）の両形式を受け付ける。`MATCH FULL` / `MATCH SIMPLE`、`DEFERRABLE`、参照アクション `NO ACTION` / `RESTRICT` / `CASCADE` / `SET NULL` / `SET DEFAULT` に対応。
- 既存テーブルに対しては、[`ALTER TABLE ... ADD CONSTRAINT`](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/alter-table-syntax-support.html) が `CHECK` / `FOREIGN KEY` に `NOT VALID` を要求する。制約は新規書き込みに即座に適用され、既存行の検証は `ALTER TABLE ASYNC ... VALIDATE CONSTRAINT` が非同期 DDL ジョブとして行う（`sys.jobs` で観測可能）。
- `DROP CONSTRAINT` / `RENAME CONSTRAINT` / `ALTER CONSTRAINT` に対応。
- 参照整合性はスナップショット検証とコミット時の競合解決で維持される。そのため FK チェックは参照側・被参照側テーブルの DML に追加リードを発生させ、被参照キーへの並行変更はブロックではなく直列化エラー（`OC000` / SQLSTATE `40001`）でトランザクションを失敗させる。`CASCADE` / `SET NULL` / `SET DEFAULT` は起点となったトランザクション内で子行を書き換えるため、3,000 行/トランザクション制限にカウントされる。

キットは DSQL に FK が無い前提で構築されており、3 つの層で FK の使用を阻止していた。`transformSql` が生成 SQL から
inline `REFERENCES` / `CONSTRAINT ... FOREIGN KEY` / 単独 `FOREIGN KEY` 句を無言で除去し、`validateSql` /
`validateStatement` が残存を拒否し、`AGENTS.md` が Drizzle スキーマでの `.references()` を禁止していた。
DSQL が FK DDL を実行できない間は、無言での除去が正しい互換シムだった。実行できるようになった今、同じ挙動は
利用者が意図して宣言した制約を捨て、`schema.ts` と異なるスキーマを生成する。これは正しさの問題であり、
キット自身の DSQL 制約一覧が「point-in-time snapshot であり、最新のドキュメントで確認すること」と
記していた、まさにその想定ケースにあたる。

## 決定

参照整合性をデータベース側に移し、`packages/db/src/dsql-compat.ts` を生成 SQL と DSQL 方言を突き合わせる
単一の地点として維持する。

### FK DDL はパススルーし、`ADD CONSTRAINT` を DSQL 方言へ書き換える

`transformSql` は FK 関連のものを一切除去しない。`CREATE TABLE` 内では DSQL が drizzle-kit の出力をそのまま
受け付ける。`FOREIGN KEY` / `CHECK` を伴う `ALTER TABLE ... ADD CONSTRAINT` については、DSQL の文法が要求する
` NOT VALID` を変換で付与する。これは `CREATE INDEX` → `CREATE INDEX ASYNC` と同じ扱いであり、理由も同じで、
drizzle-kit が出力するのは標準 PostgreSQL であり、それを翻訳するのがキットの役割で、利用者に DSQL 方言を
手書きさせることではない。書き換えの判定はコメントと引用符付き識別子を除去したビュー上で行い、
`ADD CONSTRAINT ... UNIQUE USING INDEX`（この文法は `NOT VALID` を取らない）はスキップし、冪等である。
`check-dsql-compat.ts` は `generate` のたびにコミット済みの全マイグレーションを再変換し、`migrate.ts` は
実行時にも再度変換するためである。

### DSQL が依然拒否するものを検証し、受け付けるようになったものは拒否しない

`REFERENCES` と `FOREIGN KEY` を post-transform チェックから、`DROP CONSTRAINT` を unfixable パターンから削除する。
代わりに 2 つのチェックを置く。`CHECK` / `FOREIGN KEY` を伴いながら `NOT VALID` の無い `ADD CONSTRAINT`
（変換を迂回する手書き SQL に対する defence-in-depth）と、inline `REFERENCES` を伴う `ADD COLUMN`
（DSQL の `ADD COLUMN` 文法は制約を受け付けない。従来はこの句が先に除去されていたため露見しなかった）。
`SET DEFAULT` の unfixable パターンは `ALTER COLUMN ... SET DEFAULT` に絞る。`ON DELETE SET DEFAULT` が
正当な FK 文法となり、そのままでは誤検出するためである。

`ALTER TABLE` 許可リスト全体の陳腐化（`DROP COLUMN`、`ALTER COLUMN TYPE`、`SET`/`DROP NOT NULL`、
`SET`/`DROP DEFAULT`）は本 ADR のスコープ外であり、別途追跡する。

### サンプルスキーマで外部キーを採用する

`TodoItem.userId` に `.references(() => users.id)` を宣言し、`migrations/0002_todo_user_fk.sql` で適用する。
参照アクションは既定の `NO ACTION` とする。ユーザーあたりの Todo 件数に上限が無く、カスケードは
3,000 行/トランザクション制限にカウントされるためである。既存行を持つデータベースが検証済み制約へ収束するよう、
このマイグレーションは `ALTER TABLE ASYNC ... VALIDATE CONSTRAINT` も投入する。この文は fire-and-forget であり、
ランナーが既に `CREATE INDEX ASYNC` に対して行っている扱いと一貫している。

`apps/webapp/src/lib/safe-action.ts` のアプリケーション層のユーザー存在チェックは維持する。これは認証・
オンボーディングのゲートを兼ねており、AWS のガイダンスも独自のエラーハンドリングのために外部キーと
アプリ層チェックの併用を推奨している。`relations()` は変更しない。クエリビルダの join を定義するものであり、
SQL 制約とは独立している。

### 却下した代替案

- _FK DDL の除去を継続する_: 互換シムとして正しかった挙動が、いまや `schema.ts` とデプロイ済みスキーマの無言の乖離となり、もはや不要なパターンを教えてしまう。
- _サンプルスキーマで `ON DELETE CASCADE` を使う_: カスケード削除は削除トランザクション内で子行を書き換え、3,000 行制限にカウントされるため、Todo を多く持つユーザーが不透明な失敗に当たる。AWS は子行のカーディナリティが読めない場合に `NO ACTION` / `RESTRICT` を推奨している。大量の fan-out に対しては明示的なバッチ削除が引き続き文書化されたパターンである。
- _マイグレーションランナーで `sys.wait_for_job` をブロッキング待機する_: 非同期 DDL ジョブをランナーが待つことになり、ポーリングが加わって、`CREATE INDEX ASYNC` で確立済みの fire-and-forget の扱いを崩す。新規デプロイではテーブルが空であり検証は些少である。
- _Drizzle DSL 上の FK 使用を守る oxlint ルールを再追加する_: もはや守るべきものが無く、`no-restricted-syntax` が使えない理由は ADR-003 に記録済みである。

## 結果

- `packages/db/src/dsql-compat.test.ts` の FK 不変条件を新しい保証（パススルー、`NOT VALID` 付与とその冪等性、`UNIQUE USING INDEX` の除外、`DROP CONSTRAINT` の受理、参照アクションの誤検出ガード）に沿って書き換え、参照先を ADR-003 から本 ADR に変更した。
- 既に暗黙の外部キーを持っていたスキーマは実際の制約を得るが、同時に上記の追加リードとコミット時の競合挙動も引き受ける。ホットなテーブルに外部キーを追加する前にベンチマークすること。
- `ALTER TABLE ASYNC ... VALIDATE CONSTRAINT` は投入するだけで待たない。ジョブが成功するまで、制約は新規書き込みを強制する一方で既存の孤児行を許容する。データが入ったデータベースにデプロイした後は `sys.jobs` を確認すること。
- ランナーが文の `COMMIT` と台帳への挿入の間でクラッシュした場合でも `0002` の再実行は安全である。DSQL は制約の重複を `constraint "..." for relation "..." already exists` と報告し、これはランナー既存の "already exists" スキップに一致する。また検証済み制約への `VALIDATE CONSTRAINT` はエラーなく受理される。
- ADR-001 と ADR-003 は歴史的記録として無編集のまま残す。v3.0.0 の `design.md` と `migration-prompt.md` も同様で、これらは FK 対応前のパイプラインを記述している。
