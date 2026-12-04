# 通信仕様

## 対象

シミュレータ・ROS 2 BridgeとFleet Platformの間で使うMQTTメッセージを定義する。

Phase 1では、テレメトリ、接続状態、コマンド、受領確認（ACK）を扱う。メッセージはUTF-8のJSONとし、型と検証処理を`packages/protocol`に置く。

Phase 0ではMosquittoの起動と検証用トピックの送受信までを実装した。Phase 1では`packages/protocol`にこの文書のトピック生成・解析と、テレメトリ、接続状態、コマンド、ACKの型・実行時検証を実装済みである。

MQTTを採用した背景とトレードオフは[ADR 0002](adr/0002-mqtt-protocol.md)に記載する。

## トピック

| トピック | 送信元 | 受信先 |
|---|---|---|
| `fleet/v1/devices/{deviceId}/telemetry` | デバイス | MQTT受信処理 |
| `fleet/v1/devices/{deviceId}/telemetry-receipts` | MQTT受信処理 | デバイス |
| `fleet/v1/devices/{deviceId}/bridge-events` | Bridge | MQTT受信処理 |
| `fleet/v1/devices/{deviceId}/bridge-requests` | API | Bridge |
| `fleet/v1/devices/{deviceId}/bridge-receipts` | MQTT受信処理 | Bridge |
| `fleet/v1/devices/{deviceId}/status` | デバイス・ブローカーのLWT | MQTT受信処理 |
| `fleet/v1/devices/{deviceId}/commands` | API | デバイス |
| `fleet/v1/devices/{deviceId}/command-acks` | デバイス | MQTT受信処理 |

`deviceId`は機体ごとに一意とする。使用できる文字は英数字、ハイフン、アンダースコアとし、1〜64文字に制限する。

`packages/protocol`は`createTelemetryTopic`、`createTelemetryReceiptsTopic`、`createStatusTopic`、`createCommandsTopic`、`createCommandAcksTopic`と`parseMqttTopic`を公開する。生成関数は不正なdeviceIdにTypeErrorを返す。topicは完全一致で解析する。

トピックとメッセージ内のdeviceIdが一致しない場合は受け付けない。

Phase 0の動作確認で使う`fleet/test`、`fleet/test/verify-*`、`fleet/health`はブローカー検証専用であり、Phase 1の通信仕様には含めない。

### AWS IoT Coreでの識別と認可

Phase 2でも上表のproduction topicを変更しない。デバイスはThing name、MQTT clientId、メッセージ内とtopic内のdeviceIdを一致させる。

デバイスごとに異なるX.509証明書を使い、自機telemetry・status・ACKのpublishと、自機commands・telemetry-receiptsのsubscribe / receiveだけを許可する。clientIdは対象deviceIdへ固定し、他機体のtopicや権限外の送受信は拒否する。

telemetry-ingestorとAPIは独立した証明書と固定clientIdを使う。ingestorはtelemetry・status・ACKのsubscribe / receiveとreceiptのpublish、APIはcommandのpublishだけを許可する。

AWS IoT Coreの通常経路でもQoSとretainはこの文書の定義を維持する。Basic Ingestの`$aws/rules/<ruleName>/` prefixはPhase 2.5の負荷確認時だけproduction topicの前へ付け、通常のデバイス通信には使わない。詳細は[ADR 0004](adr/0004-aws-iot-connection-and-credentials.md)に記載する。

## 配信設定（現在）

| メッセージ | QoS | retain |
|---|---:|---|
| テレメトリ（simulator publish / ingestor subscribe） | 1 | false |
| テレメトリ保存確認receipt | 1 | false |
| 接続状態 | 1 | true |
| コマンド | 1 | false |
| ACK | 1 | false |
| ROS telemetry / status / ACK / bridge-events / bridge-requests / 各receipt | 1 | false |

接続状態のretain=trueは既存simulatorの契約。ROS Bridgeのstatus v1はretain=falseで、ONLINEはMQTT接続だけを示す。DB保存receipt、受領ACK、goal受付、実行終端、停止観測を区別する。Bridge topic生成は`createBridgeEventsTopic`、`createBridgeRequestsTopic`、`createBridgeReceiptsTopic`を使う。

Phase 1の旧telemetryは欠損を許容する。Phase 3ではsimulatorがSQLite保存とQoS 1再送、ingestorがQoS 1購読・冪等保存・DB commit後のreceipt通知を行う。PUBACKだけでは削除せず、保存確認まで同じ最古行を再送する。容量・永続領域・復旧条件の保証境界は[ADR 0005](adr/0005-delivery-and-recovery.md)に従う。

コマンドはretainしない。Phase 1では永続セッションを使わず、オフライン中のコマンドを後から配送する機能は設けない。

QoS 1でも、操作が一度だけ実行されることや、ACKが必ず届くことは保証しない。

## 共通項目

### Phase 6のROS 2契約

v0.6.0の起動・通信対応表・更新順と責務/保証範囲は[ROSデモ](ros-demo.md)を入口とする。Phase 6のリリース名v0.6.0と、Bridgeなどのpackage versionは別の識別子である。#224でBridgeを0.6.0、Gazebo Adapterを1.1.0へ更新した。wireと実行時検証の正は`packages/protocol`で、Pythonは生成schemaと共通fixtureを使う。

#196で[ROS_HEALTHと機体側拒否の証拠](ros-recovery.md)をbridge-events v1へ追加した。healthはcommandを捏造せず、接続・観測鮮度・未解決goal・欠損件数を分離する。DB receiptまで再送し、新Bridgeのreadyは新鮮なhealthでも検証する。GOAL_REJECTEDは照合できた場合だけadapterDecisionのreason/CDR/hashを持つ。

Gazebo X3の停止観測は同じ`bridge-events`トピックへ`schemaVersion: 2`の`STOP_OBSERVATION`として送る。`HOLD`の観測には起動世代の`serverInstanceId`、`clockEpoch`、終端観測以降1秒以上の連続したodometryを含める。保存側は連番・source時刻・受信UTC・速度・yaw角速度を検証して停止を確定する。停止観測の受付は終端から15秒以内かつ元のAction期限内とする。`schemaVersion: 1`の停止観測は従来の`IDLE`形式と5秒の受付上限を使う。

`clockEpoch`はBridgeの受信世代、`worldClockEpoch`は`serverInstanceId`で特定するGazebo worldの時計世代を示す。worldリセット後は元の起動世代で操作を再開しないため、停止観測が参照するworld世代は0とする。停止窓に含まれる保存サンプルは、同じsource時刻の停止サンプルと照合する。Adapterでの観測からBridgeでの受信までを200 ms以内とし、`HOLD`、制約なし、並進速度50 mm/s以下、yaw角速度50 mrad/s以下を確認する。両経路は並進速度のノルムとyaw角速度の絶対値を整数へ切り上げる。保存サンプルの軸ごとの丸め値とも整合することを確認する。窓の端にかかる100 ms区間は、窓内に入るサンプルだけを照合し、接触監視は端を含む全バッチで確認する。未到着バッチは再送を待ち、保存済みバッチの欠測や矛盾は`CONFLICT`として記録する。

Gazebo X3の構成報告、結果報告、`SIMULATION_EVIDENCE`は`bridge-events` v2を使う。結果の`finishedAt`はUTC、`result.observation.sourceNs`は元のGazebo時刻とする。Adapterは終端時に直近200 ms以内に受信した姿勢と速度を使う。鮮度を確認できない結果はBridgeで`UNCERTAIN`にする。

`SIMULATION_EVIDENCE`はシミュレーション時刻の1秒を100 msの10区間に分ける。各区間で受信した位置・姿勢・速度・電池・mode・制約・接触を最大1件記録し、未受信区間は欠測数に残す。接触は20 msごとの監視窓から`CLEAR`、`CONTACT`、`UNKNOWN`を記録する。Bridgeは重要outboxに保存し、PostgreSQLの`simulation_evidence_events`への保存確認まで同一eventを再送する。保存側は世界・構成・連番の範囲を検証し、同じ観測範囲やevent IDへの別本文を拒否する。Gazeboの停止確定には、停止窓を覆う同一goalの欠測なし・接触なしの保存済み観測が必要になる。

#195で[中断通信](ros-cancellation.md)を追加した。bridge-requests v1のCANCEL_COMMANDは固定command/goal/config/serverとcancelId・10秒期限を持つ。bridge-events v1のCANCELで受領・送信意図・ROS受付/拒否・不確定を通知し、実行終端と停止観測は既存の別eventを使う。QUERY_COMMAND_STATEは未追加。

#189の[ADR 0008](adr/0008-ros2-bridge-contract-and-recovery.md)にROS topic/Action、QoS、batteryの比率→%、LOCAL/GPSと欠測、ROS時刻/UTC、commandId/goal UUID、cancel/停止の対応を定めた。現行telemetry v1/v2とACK v3にはROSのLOCAL・非開始拒否・CANCELLEDを無理に詰め込まない。

#192で[ROS telemetry v3の変換・永続再送・DB保存・観測API](ros-observations.md)、#193で[能力と実稼働構成の記録](bridge-configuration.md)、#194で[ROS command v3とAction実行・復旧](ros-command-journal.md)を追加した。LOCAL・欠測をGPS列へ投影しない。ROS対象だけへtargetKind=ROS2・expectedConfigurationId・resultDeadlineを持つcommand v3を送り、受領/期限拒否はACK v2、実行結果はbridge-events v1で通知する。simulatorのcommand v2/ACK v3と混在させない。bridge-events/bridge-receiptsは構成・goal受付・feedback・実行終端・停止観測とDB保存確認を扱う。readyは構成・観測・排他から判定する。中断は上記#195の契約に従い、未知の形式を旧parserで扱えるとは仮定しない。

### Phase 5の通信契約（opt-in OTA）

#165の[ADR 0007](adr/0007-ota-update-evaluation-and-recovery.md)で、既存の`fleet/v1/devices/{deviceId}/`配下に`ota-requests`、`ota-events`、`ota-receipts`を追加する設計を定めた。いずれも新規schemaVersion 1、QoS 1・retainなし。APPLY_RELEASE / STOP_UPDATE / QUERY_STATEと進捗・boot/version/health・DB保存receiptを扱う。既存command v2・ACK v1/v2/v3・telemetry v1/v2・status/receipt v1はそのまま維持する。

deploymentId・stageId・targetId・attemptId・commandId・releaseId/digest・fence・期限を照合し、eventの重複/衝突・古いattempt・遅着を分ける。fenceは64bit整数の10進文字列とし、healthは期限付きchallengeと継続観測で評価する。受領・適用・評価・停止確認・回復成功を別に記録する。初期OTA開始期限300秒・結果期限600秒はstage解禁時に固定し、既存commandの期限へ影響させない。

#167で上記topicの生成/解析、OTA v1のZod schema・型・scope照合とTerraformのIoT Policy定義を追加した。契約・掲載JSON・採否規則は[OTA通信仕様 v1](ota-protocol.md)を参照する。#168で[端末の実適用](ota-device.md)、#170で[INVENTORY・ingestorの保存/receipt・QUERY照会と継続health評価](ota-evaluation.md)、#171で[段階承認・APPLY配送・停止と再開](ota-rollout.md)を追加した。未対応端末へOTAを送らず、受信側・Policy・supervisorを揃えてから有効にする。実AWSへのPolicy適用は今回行わない。

#172〜#175で明示復旧・介入記録と10台E2Eまで追加した。既存command/ACK/telemetryの互換性を維持し、OTA専用event/receiptを通常ACKへ混ぜない。[デモと更新順序](ota-demo.md)に受付・受領・適用・評価、停止とrollbackの違いをまとめる。MQTT PUBACKやSTOREDは更新成功を示さない。

### 現在のメッセージ

#152で実行結果を受領ACKと分け、同じcommand-acks topic上のACK v3を追加した。command v2、受領・期限拒否ACK v1/v2の互換性は維持する。結果通知の責務と互換性、成功条件は[commandの実行結果通知](command-results.md)と[ADR 0006](adr/0006-fleet-operations-alerts-and-audit.md)を参照する。

Phase 4のgroup・fleet operation・alert・auditはHTTP APIとDBのモデルであり、group共有topicや一括command payloadは追加しない。APIが受付時の対象ごとに異なるcommandIdのcommand v2を作り、既存の機体別topicへ送る。Idempotency-KeyはHTTP受付用でMQTT payloadには含めない。通常の1操作の上限は100台（設定範囲1〜1000）で、設定上限は性能保証ではない。QoS・retain・IoT Policyの変更はない。手順と状態の読み方は[複数機体運用デモ](fleet-demo.md)を参照する。

| 項目 | 内容 |
|---|---|
| `schemaVersion` | telemetry・command・simulatorの受領ACKは`2`、実行結果通知は`3`。旧v1、status、telemetry-receiptsは`1` |
| `deviceId` | 対象デバイスのID |
| `timestamp` | メッセージ作成時刻。UTCのISO 8601形式 |

時刻の例は `2026-09-25T08:00:00.000Z`。

デバイスの時刻とサーバーの受信時刻は別に保存する。オンライン判定にはサーバーの受信時刻を使う。

payloadの必須項目や意味を変える場合は、対象メッセージのschemaVersionを更新する。topicはルーティングを変える場合だけ更新する。

## テレメトリ

原則として5秒ごとに送信する。

```json
{
  "schemaVersion": 2,
  "deviceId": "drone-001",
  "sessionId": "a065e32b-c00b-452e-9cb1-3b52c43962fb",
  "sequence": 1234,
  "timestamp": "2026-09-25T08:00:00.000Z",
  "payload": {
    "battery": 78,
    "latitude": 35.4,
    "longitude": 139.6,
    "altitude": 32,
    "temperature": 48,
    "status": "FLYING"
  }
}
```

`packages/protocol`はZodの`telemetryMessageSchema`と、スキーマから推論した`TelemetryMessage`型を公開する。`schemaVersion=1`と`2`を受け付け、v2では`sessionId`を必須とする。`parse`または`safeParse`で検証した値では、入力に含まれる未知の追加フィールドを無視して取り除く。

`sessionId`は小文字・ハイフン付き36文字のUUID v4とする。simulatorは機体ごと・プロセス起動ごとに生成し、MQTT再接続では変えない。load-generatorも実行ごと・機体ごとに生成する。レポート用の`LOAD_SESSION_ID`とは別の値である。再起動後は新しい`sessionId`で`sequence=0`から始める。同一セッション内の連番は単調増加する。simulatorは通信失敗時も同じ識別子を再送し、容量超過などで破棄した場合は欠番が残り得る。欠番だけで原因を断定せず破棄記録と照合する。1件の識別子は`(deviceId, sessionId, sequence)`とし、異なるセッションの同じ連番は別データである。

旧v1 telemetryは移行中も受信・保存するが、`sessionId`がないため重複排除の対象にしない。v2は`(deviceId, sessionId, sequence)`で永続的に重複排除する。同じ送信内容の再受信は成功扱いにし、内容が違う場合は衝突として警告し、既存行を上書きしない。受信時刻は内容照合に含めない。移行と計測の詳細は[telemetry保存の冪等化](load-testing/telemetry-idempotency.md)を参照する。保存確認receiptは#128で追加した。詳細は[telemetry保存確認receipt](telemetry-receipts.md)を参照する。topicは変えず、ingestorはQoS 1で購読する。

### 項目

| 項目 | 型・範囲 | 単位・意味 |
|---|---|---|
| `sequence` | 0以上の安全な整数 | デバイスごとの送信連番 |
| `sessionId` | UUID v4、小文字・36文字（v2のみ必須） | 機体の起動セッション |
| `battery` | 0〜100の数値 | % |
| `latitude` | -90〜90の数値 | 緯度、度 |
| `longitude` | -180〜180の数値 | 経度、度 |
| `altitude` | 0以上の有限数値 | シミュレータの離陸地点を基準とした高度、m |
| `temperature` | 有限数値 | シミュレータが生成する機体温度、℃ |
| `status` | 定義済みの文字列 | 飛行状態 |

位置はWGS 84の緯度・経度を使う。

Phase 1の飛行状態は次の3つとする。

- `IDLE`
- `FLYING`
- `RETURNING_HOME`

飛行状態と接続状態は区別する。通信が途絶えても、最後に受信した飛行状態は履歴として保持する。

### 連番

sequenceは起動時に0から始め、送信ごとに1増やす。MQTTの再接続ではリセットしない。

プロセスの再起動では0に戻るため、deviceIdとsequenceだけを一意キーにしない。v2はsessionIdを含む一意キーで保存し、別sessionIdの同じsequenceは別行として保存する。

## 接続状態

```json
{
  "schemaVersion": 1,
  "deviceId": "drone-001",
  "timestamp": "2026-09-25T08:00:00.000Z",
  "payload": {
    "status": "ONLINE",
    "reason": "CONNECTED"
  }
}
```

| status | reason | 用途 |
|---|---|---|
| `ONLINE` | `CONNECTED` | 接続完了 |
| `OFFLINE` | `SHUTDOWN` | 正常終了 |
| `OFFLINE` | `CONNECTION_LOST` | LWTによる切断通知 |

`packages/protocol`はZodの`connectionStatusMessageSchema`と、スキーマから推論した`ConnectionStatusMessage`型を公開する。接続状態はテレメトリの飛行状態とは別の型であり、表にないstatusとreasonの組み合わせは受け付けない。

### 接続・切断時の処理

- 接続時に、OFFLINE / CONNECTION_LOSTをLWTとして設定する。
- 接続が完了したら、ONLINE / CONNECTEDをretain付きで送信する。
- 正常終了時は、OFFLINE / SHUTDOWNを送信してから切断する。
- 予期しない切断はLWTで通知する。

LWTのtimestampは接続時に作成した値であり、実際の切断時刻ではない。切断通知を受け取った時刻は、サーバー側で別に記録する。

### オンライン判定

初期のタイムアウトは15秒とし、設定で変更できるようにする。

- 通常配信のONLINEまたはテレメトリを受信したら、最終受信時刻を更新する。
- OFFLINEを受信したらオフラインにする。
- 最終受信から15秒以上経過した場合もオフラインにする。
- その後、新しいONLINEまたはテレメトリを受信したらオンラインへ戻す。

購読開始時に再配信されたretainedメッセージだけでは、オンラインと確定しない。現在の接続を示す新しい通知かテレメトリを待つ。

## コマンド

```json
{
  "schemaVersion": 2,
  "commandId": "5c15de4f-6957-4f4f-b3cf-8cb9e733d63c",
  "deviceId": "drone-001",
  "type": "RETURN_HOME",
  "timestamp": "2026-09-25T08:00:00.000Z",
  "expiresAt": "2026-09-25T08:00:30.000Z"
}
```

| 項目 | 内容 |
|---|---|
| `commandId` | APIが発行するUUID |
| `type` | `RETURN_HOME` または `REBOOT` |
| `expiresAt` | v2で必須。timestampより後のUTC時刻。APIの既定は30秒後 |

`packages/protocol`はZodの`commandMessageSchema`と、スキーマから推論した`CommandMessage`型を公開する。

### シミュレータの動作

- `RETURN_HOME`：ACKを送信し、飛行状態をRETURNING_HOMEへ変更する。
- `REBOOT`：受領と操作開始を永続化し、ACKのPUBACKを待たずに模擬的な切断・再接続を行う。再接続後はONLINEを通知する。

飛行や再起動の完了通知はPhase 1に含めない。

### 重複受信

同じcommandIdを再受信した場合は、操作を繰り返さずACKを再送する。

simulatorはcommandId・本文・受領・操作試行・結果・再送待ちACKをSQLiteへ保存する。同じIDで内容が違う場合は拒否する。開始記録後に停止した場合は結果不明とし、自動再実行しない。保持期間・容量・時計の前提と停止境界は[コマンドの期限と永続化](command-durability.md)を参照する。

## ACK

```json
{
  "schemaVersion": 2,
  "commandId": "5c15de4f-6957-4f4f-b3cf-8cb9e733d63c",
  "deviceId": "drone-001",
  "status": "ACKNOWLEDGED",
  "timestamp": "2026-09-25T08:00:01.000Z"
}
```

`ACKNOWLEDGED`は有効なコマンドを受け付けたことを示し、操作の成功や完了を意味しない。v2/v3の`REJECTED_EXPIRED`は期限のため操作を開始しなかったことを示す。simulatorは受領・期限拒否をv2、実行結果をv3で通知する。

`packages/protocol`はZodの`commandAcknowledgementMessageSchema`と`CommandAcknowledgementMessage`型を公開する。v3ではこの型に受領通知と実行結果の両方を含むため、statusで区別する。コマンドと通知は`commandId`と`deviceId`で対応付ける。

受信側は、commandIdとdeviceIdが保存済みのコマンドに一致することを確認する。不明なコマンドへのACKは状態更新に使わず、ログに残す。

## 実行結果通知

同じcommand-acks topicへQoS 1・retainなしで送る。v3の受領・期限拒否にはstartedAtを付けない。実行状態にはstartedAtを必須とし、timestampはstartedAt以降でなければならない。

```json
{
  "schemaVersion": 3,
  "commandId": "5c15de4f-6957-4f4f-b3cf-8cb9e733d63c",
  "deviceId": "drone-001",
  "status": "SUCCEEDED",
  "startedAt": "2026-10-14T00:00:01.000Z",
  "timestamp": "2026-10-14T00:00:11.000Z"
}
```

| status | 意味 |
| --- | --- |
| RUNNING | 操作開始を永続化した |
| SUCCEEDED | 定義した完了条件を満たした結果を永続化した |
| FAILED | 実行失敗の結果を永続化した |
| UNCERTAIN | 開始後停止などで結果を判定できず、自動再実行しない |

ingestorは作成時刻以上・開始期限未満のstartedAtを検証し、機体時刻とサーバー受信時刻を別に保存する。配送状態と実行状態は別項目とし、SUCCEEDEDだけから受領ACKを補完しない。後着・衝突・再送と保証境界は[commandの実行結果通知](command-results.md)に定める。

## コマンドの管理状態

以下はDBとAPIで扱う状態であり、すべてがMQTTメッセージとして送られるわけではない。

| 状態 | 意味 |
|---|---|
| `PENDING` | DBへ記録済み、送信待ち |
| `SENT` | ブローカーへの送信を確認した |
| `ACKNOWLEDGED` | デバイスから受領確認が届いた |
| `FAILED` | 試行上限まで送信を確認できなかった |
| `TIMED_OUT` | ACK待ちの期限を過ぎた |
| `EXPIRED` | 未試行で操作開始期限を過ぎた、または端末から期限切れを受信した |

正常系はPENDING → SENT → ACKNOWLEDGEDとする。

ACK待ちの期限は、初期設定でコマンド作成から30秒とする。期限を過ぎても有効なACKが届いた場合はACKNOWLEDGEDへ更新し、期限超過の記録を残す。

ACKが送信結果のDB更新より先に届く場合もあるため、ACKNOWLEDGEDを後からSENTへ戻さない。

Phase 3ではAPI outboxから期限内に同じcommandIdを再送する。FAILEDやTIMED_OUTは、デバイスが操作していないことの証明にはならない。

## 入力検証

受信時は、少なくとも以下を確認する。

- JSONとして解釈できる。
- schemaVersionが対応範囲内である。
- 必須項目、型、値の範囲が正しい。
- トピックと本文のdeviceIdが一致する。
- コマンドや状態の値が定義済みである。

不正なメッセージは処理せず、原因をログに残す。受信処理全体は停止させない。

同じバージョン内の拡張を許容するため、未知の追加フィールドは無視する。必須フィールドの意味を変更する場合はバージョンを上げる。

## 現在の制約

- v2 telemetryはSQLite commitからDB保存receiptまで保持し、同じ識別子・同じ本文を再送する。容量・永続領域・通信とDBとreceipt経路の復旧条件付きであり、exactly-once配送ではない。
- SQLite commit前、容量超過、ディスク故障・volume消失、停止中の未生成サンプルは保持できない。旧v1 telemetryはreceipt・永続的な重複排除の対象外である。
- 実行通知はDBに保存するが、PUBACKはDB保存確認ではない。結果が失われた場合は未報告や進行中のまま残り得る。集約・結果APIと画面は#140〜#141で扱う。
- コマンド履歴の永続領域・期限判定の時計・容量の前提が失われる場合は、重複防止の保証範囲外となる。
- APIの202はcommand/outboxの受付であり、送信確認でも受領ACKでもない。outboxは期限・試行上限内で再送する。別のHTTP POSTで作られた新しいcommandIdの重複操作は防がない。
- ローカルMosquitto構成は開発用の匿名接続であり、外部公開しない。
- AWS IoT Core構成ではX.509証明書で個体認証し、IoT Policyでtopicを制限する。アプリケーション側でもtopicと本文のdeviceId照合を継続する。

## Phase 3で追加する通信

[ADR 0005](adr/0005-delivery-and-recovery.md)で実装方針を決めた。telemetryのv2化・保存確認、command/ACKのv2化とsimulatorの永続履歴、API outboxによる期限内の再送は実装済みである。

- telemetryにUUID v4の`sessionId`を加えて`schemaVersion=2`へ進めた。topicは変えず、`deviceId + sessionId + sequence`を1件の識別子とする。DBでの一意制約と重複排除は#112で実装済みである。
- telemetryのpublishとingestorのsubscribeをQoS 1にした。`fleet/v1/devices/{deviceId}/telemetry-receipts`を追加し、ingestorがPostgreSQLへ保存した後にQoS 1・retainなしで送信する。simulatorはQoS 1で受領通知を購読し、一致する保存確認を受けてからSQLiteの行を削除する。MQTTのPUBACKだけでは削除しない。
- commandに必須の`expiresAt`を追加して`schemaVersion=2`へ進めた。`expiresAt`は操作開始の期限であり、期限内に受領しても操作開始前または再起動後に期限切れなら実行しない。ACKも`schemaVersion=2`へ進め、受領を示す`ACKNOWLEDGED`と、受領前・受領後を問わず期限切れで操作を開始しなかったことを示す`REJECTED_EXPIRED`を定義する。受領ACKは操作完了を意味しない。APIは受領後の期限切れ通知で`ACKNOWLEDGED`から`EXPIRED`へ更新し、受領済みの事実を履歴に残す。遅れて届いた受領ACKで`ACKNOWLEDGED`へ戻さない。Phase 3のv2ではUNCERTAINを端末にだけ残したが、#152でv3の実行通知として追加した。command/ACKのtopicは変えない。
- APIはcommandとoutboxを同じDB transactionで保存し、期限内に同じcommandIdを再送する。端末は処理済みcommandIdとACKを永続化し、重複した操作を避ける。

設定値、保持できない条件、時計とディスクの前提は[復旧デモと運用制約](recovery-demo.md)にまとめた。未確認telemetryの時間保持期限はなく、commandの操作開始期限30秒とは別である。DBの重複排除情報はtelemetry行の存続期間保持し、端末のcommand履歴は期限から7日・10000件を上限に次の受信時に掃除する。容量によって期限切れ履歴を早く消す場合があり、履歴を消した後も期限切れcommandは実行しない。

旧telemetry v1は受け付けるが、保存確認と永続重複排除の対象にしない。commandの新規送信・実行はv2へ切り替える。新しいsimulatorはv1 commandを実行しない。ingestorは既存v1行のv1 ACKを受け付けるが、v1/v2のACKを別versionの行へ反映しない。更新はcommand受付を止めたうえでサービスを揃えて行う。詳細は[コマンドの期限と永続化](command-durability.md)を参照する。
