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
