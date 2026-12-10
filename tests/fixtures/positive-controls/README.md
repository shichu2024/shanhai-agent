# T3 阳性对照夹具（批次四 DoD-②/P2-4）

每族一个样本：密钥族（positive-control.secret.txt）/ 扩展名族（.gguf）/ 魔数族（renamed-weight.dat）/ safetensors 结构族（.safetensors）。
豁免入配置（src/scripts/releaseScan.ts DEFAULT_SCAN_CONFIG.exemptions，可审计）；scanForRelease(夹具目录, 无豁免配置) 必须全命中（测试锁定）。

## TASK-399 安全修复批 B 追加（每族一个样本，样例均为合成假值——固定填充字符，非真实凭据）

- F-05 密钥规则新族（UTF-8 文本，一文件一族）：`positive-control.<族>.txt`——github-pat / ghr / sk-live / npm / jwt / pgp / bearer / bigmodel / portal-token / hex32。
  hex 两族（portal-token / hex32）按「形态边界」锚定：须带键名语境方命中（样例分别为 URL fragment `token` 键、`api_key` 键）。
- F-06 解码扫描族（UTF-16 二进制字节，一文件一族，`.gitattributes` 钉 `-text`）：`positive-control.utf16{le,be}-{bom,nobom}.txt`，载荷为既有 OpenAI 族合成样例。
- 返修 R1 补齐：UTF-32 族 `positive-control.utf32{le,be}-bom.txt`；白名单外扩展名带 BOM（二进制探测分支）`positive-control.{utf16le,utf32le}-bom.dat`。
- 生成器随批归档（证据目录 `gen-fixtures.mjs`），确定性重建；测试锁定：tests/wp399-1-f05-secret-rules.test.ts、tests/wp399-2-f06-utf16-text.test.ts。
