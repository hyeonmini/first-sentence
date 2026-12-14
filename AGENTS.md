# 첫 문장 — AGENTS.md

프로젝트 ID: `first-sentence`. 공개 저장소다. 내부 상태, 개인정보, 비밀값을 커밋하지 않는다.

## 구조
- `server.js`: 로컬 서버. Node 내장 SQLite를 쓰고 외부 패키지는 없다.
- `cloudflare/worker.js`, `wrangler.jsonc`: Cloudflare Workers와 D1 배포용.
- `public/`: 프런트엔드이자 Workers 정적 자산. 여기 넣은 파일은 모두 웹에 공개된다.
- `corpus/`, `scripts/import-passages.js`: 인용문 데이터.

## 실행
```bash
npm start              # http://localhost:4567, Node 22.5 이상
npm run dev            # 파일이 바뀌면 다시 시작
PORT=4600 npm start    # 다른 포트
```
- 서버는 같은 Wi-Fi에 열리고, `cloudflared`가 설치돼 있으면 **임시 외부 주소도 연다.**
  PIN을 설정한 상태에서만 켜고, 확인이 끝나면 바로 끈다.
- 코드 시험은 실제 글이 있는 `data/`가 아니라 worktree의 빈 `data/`에서 한다.

## 규칙
- API를 바꾸면 `server.js`와 `cloudflare/worker.js`의 동작을 함께 맞춘다.
- `data/`는 사용자의 글이다. 커밋하거나 내용을 출력하지 않는다.
- 비밀값은 `.dev.vars`(git 제외)와 Cloudflare Secrets에만 둔다. `wrangler.jsonc`의 `vars`에 넣지 않는다.
- 운영 배포와 D1 변경은 승인받고 한다.
