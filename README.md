# VibePay

여러 판매자의 상품 대금을 각 판매자 지갑으로 보내는 Solana 에이전트 결제 PoC입니다. 구매자가 서명한 x402 결제 요청을 검증하고, SPL Token 프로그램을 실행한 뒤 각 판매자의 토큰 계정에서 수취액을 읽습니다.

## 판매자 SDK

Node.js에서 `paidRoute`에 상품 URL, 가격, 수취 지갑과 JSON 응답 함수를 전달하면 기존 GET API에 x402 결제를 붙일 수 있습니다. 가격은 SPL 토큰의 최소 단위로 지정합니다. 구매자가 유효한 결제를 제출하면 판매자가 대금을 받고 구매자는 상품과 영수증을 받습니다.

```sh
npm ci
npm run example:merchant
```

예제는 임시 HTTP 서버와 LiteSVM에서 한 건을 결제하고 판매자의 잔액을 출력합니다. [판매자 연동 가이드와 설치 방법](packages/merchant/README.md) · [실행 예제](packages/merchant/example.mjs)

## 체인 데모 실행

```sh
npm ci
npm run test:chain
node chain/demo.mjs local
```

로컬 데모는 LiteSVM에서 세 판매자에게 실험용 SPL 토큰 demoUSD를 전송합니다. 생성된 테스트 지갑과 토큰은 해당 실행에만 사용됩니다. 공개 Devnet 정산은 테스트 SOL 확보 후 확인할 단계입니다.

[구현 및 Devnet 실행 안내](chain/README.md) · [로컬 실행 기록](chain/local-evidence.json)

## 결제 콘솔 실행 / Run the console

Use Node.js 22.16+ (tested on Node 22.22). From the repository root:

```sh
npm ci
npm test
npm start
```

Open http://127.0.0.1:4371. Approve the default 0.50 demoUSD allowance, then buy the selected three products. Seller balances increase by 0.10, 0.15 and 0.20. Retry the latest request to recover its receipt. A new 0.10 purchase exceeds the remaining 0.05 and is denied before signing.

콘텐츠 마켓에는 네이버웹툰 미리보기, 카카오페이지 웹소설 대여, 포스타입 유료 포스트를 구매 예시로 담았습니다. 각 주문은 독립 테스트 판매자의 지갑에 시연 가격으로 정산됩니다. 거래 내역에서 판매자의 수취액과 서명을 확인하거나, 정산한 주문의 구매 확인서를 열 수 있습니다. 플랫폼 콘텐츠 열람 및 제휴 결제는 제공하지 않습니다.

새 판매자는 화면 하단에서 상품과 수취 주소를 등록할 수 있습니다. 같은 판매자의 추가 상품은 같은 수취 지갑을 사용합니다. 시연용 지갑, 서명자와 예산 정책은 로컬 단일 사용자 세션에서 작동합니다. 구매 도구는 결정적 정책 실행기입니다. 각 요청은 실제 HTTP 402 교환과 서명 검증을 거치며 기본 전송은 LiteSVM에서 SPL Token 프로그램을 실행합니다. 로컬 재시작 시 새 세션을 시작합니다.

## Submission

[Project deck / 프로젝트 소개서 (한국어 + English)](artifacts/VibePay-Pitch.pdf)

Public Devnet execution can be requested with `CHAIN_MODE=devnet npm start`. It depends on test SOL availability. The verified receipts are local LiteSVM executions with the disposable demoUSD mint, not mainnet USDC receipts.
