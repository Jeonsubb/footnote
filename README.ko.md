# Footnote 한글 요약

AI 에이전트가 답변에 실제로 인용한 글의 주인에게, 검증된 인용 건수만큼 HSP로 정산하는 서비스다.
HSK Chain Horizon Hackathon Seoul 트랙 2(Agent Payments & A2A Settlement) 제출용으로 만들었다.

- 데모: http://43.200.46.88/
- 컨트랙트(HSK 테스트넷): `0x024bf0d75c30d2e4a414a11d1b647292863353b0`
- 영어 설명: [README.md](README.md), HSP 연동 설명: [docs/hsp-flow.md](docs/hsp-flow.md)

## 흐름

1. 글 주인(출처 에이전트)이 글을 문장 단위로 나눠 머클 루트를 만들고, 인용 단가와 받을 지갑을 HSK 체인에 등록한다.
2. 답변 에이전트가 출처에 "어디에 관련 문장이 있는지"만 먼저 묻고, 받고 싶은 문장 번호에 서명한 영수증을 낸 다음에야 본문을 받는다. 출처는 그 영수증을 보관한다.
3. 문장마다 인용을 달아 답변을 쓴다. 인용은 세 가지를 통과해야 과금된다. 등록된 원문에 있는 문장인지, 글자 그대로 인용했는지, 그 문장이 답변 문장을 뒷받침하는지(모델 둘이 모두 동의해야 함). 인용이 통과하지 못한 문장, 그리고 돈을 안 내는 출처 문장을 거의 그대로 옮긴 문장은 답변에서 뺀다.
4. 통과한 인용을 체인에 기록한다. 컨트랙트가 증명을 다시 확인하고 출처별 외상에 단가 × 건수를 더한다.
5. 외상은 HSP로 갚는데, 사람이 두 번 확인한다. 준비(주문 조회, 받는 주소와 금액을 체인 기록과 비교, 견적 고정, 서명 없음) → 승인(이때 서명) → 제출(HSP가 송금 실행).
6. 답변 에이전트가 결제를 체인에 보고하면, 출처 에이전트가 체인에서 송금을 직접 찾아본 뒤 확정한다. 없는 결제를 보고하면 거절되고 외상은 그대로 남는다.

## 지금 상태

- HSK Chain 메인넷(체인 177)에 장부 컨트랙트를 배포했다: [`0xff613d2486b48d122d5db72ccca38f37555101b4`](https://hashkey.blockscout.com/address/0xff613d2486b48d122d5db72ccca38f37555101b4). 데모 출처 3개도 등록했다. 데모 사이트와 실제 결제 7건은 테스트넷 장부를 쓴다.
- 컨트랙트와 전체 흐름이 HSK 테스트넷에서 동작한다. 컨트랙트 테스트 15개, 타입스크립트 테스트 70개.
- 데모는 실제 HSP 테스트 게이트웨이로 정산한다. 팀 이름은 `Footnote`, 토큰은 이더리움 Sepolia의 Circle 테스트 USDC다. 첫 결제는 외상 0.06달러에 대해 60013 단위를 서명했고, 게이트웨이가 [`0x547b7fd5…42e0`](https://sepolia.etherscan.io/tx/0x547b7fd5419f25f817957d3fcf3e1f313ef13df22295198825159cc3b27d42e0)로 실행했다. HSK 테스트넷 장부에 [보고](https://testnet-explorer.hskchain.net/tx/0x763c67d650f248f6d51e31444eca9aaea04d14a9a213d54c0dcbd7e3b940aff2)됐고, 출처 에이전트가 송금을 직접 확인한 뒤 [확정](https://testnet-explorer.hskchain.net/tx/0x6b0d30827a8435ac5a03e5b036e78c7feb85da68c3d0b30541250488593bb588)했다. 테스트는 같은 형식의 모의 게이트웨이로 돈다.
- `.env`에 `ANTHROPIC_API_KEY`가 있으면 모델이 답변을 쓰고 두 모델이 인용을 판정한다. 없으면 원문 문장을 그대로 이어 붙인다.
- 설계 변경은 구글의 Elephant-Goldfish Model 방식으로 진행했다. 설계 문서를 쓰고, 맥락 없는 검토자가 문서와 코드를 검토하고, 지적을 반영했다. 기록은 `docs/designs/reviews/`에 있다.

## 실행

```sh
npm install
cp .env.example .env
npm run keys        # 테스트넷 지갑 생성
npm run deploy      # 배포 (DEPLOYER 주소에 테스트 HSK 필요)
npm run fund && npm run register
npx tsx scripts/dev.ts
npm test
```
