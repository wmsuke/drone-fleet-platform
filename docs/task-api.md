# Task受付API

Gazebo X3の1機に、登録済みの空中homeへ戻ってホバーする `RETURN_HOME` を要求する。定義v1は成功条件、制約、evaluatorと復旧policyのversionを固定する。初回受付時のhome ID、frame、world世代と定義のSHA-256を履歴に保持する。

## POST /tasks

新規受付は既定で無効とする。DB migration、対応する API・ingestor・Bridge を更新し、Gazebo の構成と観測を確認してから API に `TASK_ADMISSION_ENABLED=true` を設定する。無効時の `POST /tasks` は503 `TASK_ADMISSION_DISABLED` を返す。既存 Task の照会と状態照合、通常 command・OTA からの予約確認は継続する。

`Idempotency-Key` にUUID v4を指定する。本文は次の3項目を取る。

```json
{
  "schemaVersion": 1,
  "type": "RETURN_HOME",
  "deviceId": "gazebo-x3"
}
```

202と `Location: /tasks/{taskId}` を返す。初回のTaskは `QUEUED`、attemptは `PREPARED` となる。同じキーと本文を再送すると元のTask IDと現在の状態を返す。異なる本文で同じキーを使うと409 `IDEMPOTENCY_CONFLICT` を返す。キーのスコープはAPI内で共通とする。未登録の機体は404、無効な入力は400、準備不足や機体予約の競合は409となる。

受付は機体行をロックし、Task予約、初回attempt、ROS構成に結び付いたcommand、既存command outbox、受付eventとauditを一括で保存する。単体・一括commandとOTAも同じ機体行をロックし、Task予約を確認する。Task側は未解決のROS操作、有効な配送期間内の旧command、OTA予約を拒否する。

旧commandの配信期限前は、publish失敗やPUBACK未確認の記録があっても予約を競合として扱う。期限以降は、その旧commandの配送期間を根拠とする拒否を解除する。

## ロールバック

先に全APIで `TASK_ADMISSION_ENABLED=false` に切り替える。Task予約の解除を確認するまで、予約を参照しない旧版へ戻したり、旧版の command・OTA 書き込みサービスを混在させたりしない。ROS停止が確認できても、Taskが評価待ち・人間待ちなら予約を保持する。照合の間は予約対応版で既存Taskの照会と状態更新を続け、Task行、outbox、journal、追加migrationを保持する。

## GET /tasks/{taskId}

Task定義とhash、状態、結果、受付・期限UTC、revision、attempt番号順の履歴を返す。各attemptにはcommand ID、元goal ID（未判明時はnull）、server世代、開始・結果期限があり、commandの配送状態とROS実行状態は別項目に保持する。

Task全体の期限は受付から300秒、初回commandの開始期限は30秒、結果期限は120秒。配送再送では同じcommand・attemptを使う。ACKは配送状態だけを変える。ROS開始証拠で実行中、機体側の結果で評価待ちになる。開始期限時点で送信試行が0回と確認できる場合は非開始失敗とし、予約を解除する。送信の可能性が残る結果不明や期限超過の場合は `WAITING_FOR_HUMAN` として予約を保持する。後続の評価・回復処理が新たなattemptを作る場合は新しいattempt IDとcommand IDを使う。

## 実行構成と評価の履歴

attemptごとの `executionContextId` と `executionContext` を返す。受付時に `desired` の有無とrevision、`expected` の構成ID・報告event ID・hashを固定する。構成本体にはBridge、Adapter、runtime、Capability Profile、運用policy、安全設定があり、Task定義からevaluatorと復旧policyのversionをたどれる。Gazebo Adapter 1.1.0はパッケージ、world、機体モデル資産、controller、contact plugin、観測・証拠コードのdigest、物理ステップ、seed、scenario、world世代内のclock epochを報告する。Adapter 1.0.0の履歴には従来のruntime digestが残る。runtime digestは報告された構成の識別子であり、稼働コンテナのOCI digestは取得しない。

送信試行の記録前に期待構成と新鮮な構成報告を照合する。報告イベントのID衝突や新しい競合報告があれば送信を見合わせる。未停止のTaskがある間は、異なるdesired構成やreported構成への切替を拒否する。Edgeは引き続きcommandの構成IDを現行構成と照合する。

実開始を示すROS feedbackまたはresultから、同一構成・journalの新鮮な報告と開始eventを `applied` に結び付ける。受付直後や非開始拒否の `applied` はnullになる。開始証拠から構成を照合できない場合は不確定として予約を保持する。受付後のdesired更新や、停止後に受信した別構成で、過去の期待・適用構成は変わらない。

AI非使用は `model.status=NOT_APPLICABLE` と空の `modelRefs` で表す。AIのversionが未報告なら `UNKNOWN` として新規受付を409 `TASK_MODEL_VERSION_UNKNOWN` で拒否する。

試行の `evaluations` に評価結果、評価器、証拠、条件別判定を返す。各評価は同じattemptのcontextに外部キーで結び付く。再評価は `supersedes` を付けた別行で記録できる。評価の生成と復旧判断は後続Issueで実装する。

受付時または実開始時に参照した構成eventと同じIDで別本文が後着すると、別種のeventであっても衝突として記録する。予約中の試行は配送再送と後着の実行結果の適用を止め、`WAITING_FOR_HUMAN` に移して予約を保持する。履歴の `configurationReportConflictEventIds` と状態変更eventから該当する構成報告をたどれる。既に保存した構成、開始証拠、評価は保持し、衝突した試行への新規評価の保存を拒否する。新しい構成報告では過去の衝突を解除しない。

Migration 0029は保存済みの衝突にも同じ判定を適用する。

Migration 0028は既存attemptにcontextを割り当て、当時のdesiredを `LEGACY_UNRECORDED` として保存する。保存済みの実行参照と一致する開始証拠があれば、最初に受信したeventを関連付ける。デプロイ時はTask受付を止め、旧APIとingestorを停止してからmigrationを適用する。その後に新APIとingestorを起動する。実行を停止確認した機体からBridge 0.6.0とGazebo Adapter 1.1.0へ更新する。停止未確認の機体では旧BridgeとAdapterを維持し、既存の証拠を照合する。
