# VibePay

여러 판매자의 상품 대금을 각 판매자 지갑으로 보내는 Solana 에이전트 결제 PoC입니다. 구매자가 서명한 x402 결제 요청을 검증하고, SPL Token 프로그램을 실행한 뒤 각 판매자의 토큰 계정에서 수취액을 읽습니다.

## 실행

```sh
npm ci
npm run test:chain
node chain/demo.mjs local
```

로컬 데모는 LiteSVM에서 세 판매자에게 실험용 SPL 토큰 demoUSD를 전송합니다. 생성된 테스트 지갑과 토큰은 해당 실행에만 사용됩니다. 공개 Devnet 정산은 테스트 SOL 확보 후 확인할 단계입니다.

[구현 및 Devnet 실행 안내](chain/README.md) · [로컬 실행 기록](chain/local-evidence.json)
