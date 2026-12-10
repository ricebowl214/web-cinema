# 🎬 웹 영화관 (Web Cinema)

친구들과 각자 다른 곳에서 **같은 영상을 같은 순간에** 보고, **채팅·음성채팅**까지 할 수 있는 실시간 웹 영화관이에요.
방장이 자기 기기의 영상을 고르면 방 안의 모두에게 공유되고, 재생·일시정지·탐색이 실시간으로 동기화돼요.

- 모바일(세로) 우선 반응형 / PC는 가로 영화관 레이아웃
- 외부 패키지 없음 — Node.js만 있으면 `node server.js`
- 방 만들기·코드/목록으로 입장·방장 권한·접속자 목록
- 실제 영상 데이터 공유(서버 업로드 → Range 스트리밍), 업로드 진행률·용량 제한
- 실시간 채팅(방장 표시, 시간), 음성채팅(WebRTC, 버튼을 눌러야 마이크 권한 요청)
- 모든 영상 720p 고정(`ffmpeg`가 있을 때 자동 변환)

## 빠른 시작

```bash
git clone https://github.com/YOUR_NAME/web-cinema.git
cd web-cinema
node server.js            # Node.js 18+ (테스트는 22+)
```

열리는 주소: `http://localhost:3000` (같은 와이파이는 터미널에 표시되는 `http://192.168.x.x:3000`)

| 환경변수 | 기본값 | 설명 |
|---|---|---|
| `PORT` | 3000 | 포트 |
| `MAX_UPLOAD_MB` | 1024 | 영상 업로드 용량 제한(MB) |
| `MAX_USERS` | 20 | 방당 최대 인원 |
| `MAX_ROOMS` | 50 | 동시에 열 수 있는 방 수 |

## 배포

### Docker (ffmpeg 포함)
```bash
docker build -t web-cinema .
docker run -p 3000:3000 -e MAX_UPLOAD_MB=1024 web-cinema
```

### 멀리 있는 친구와 보기
- VPS/클라우드(Render, Railway, Fly.io 등)에 Dockerfile로 배포하거나,
- 내 컴퓨터에서 `cloudflared tunnel --url http://localhost:3000` 또는 `ngrok http 3000` 으로 https 주소를 만들어 공유하세요.
- **음성채팅은 https(또는 localhost)에서만** 동작해요. 무료 터널/프록시는 업로드 용량 제한(예: 100MB)이 있을 수 있어요.

## 구조

```
├─ server.js            HTTP + WebSocket 서버 (방/권한/채팅/동기화/음성 시그널링/업로드/스트리밍)
├─ public/
│  ├─ index.html        로비 + 영화관 방
│  ├─ style.css         반응형 극장 테마
│  └─ app.js            접속·동기화·업로드·채팅·음성채팅
├─ test/smoke.js        서버 end-to-end 스모크 테스트 (npm test)
├─ artifact/            claude.ai 아티팩트용 단일 HTML 버전(데모, 서버 불필요)
├─ Dockerfile
└─ .github/workflows/ci.yml
```

## 동작 방식

| 기능 | 방식 |
|---|---|
| 실시간 통신 | WebSocket `/ws` (직접 구현, 의존성 없음) |
| 영상 공유 | 방장 `POST /upload`(진행률 표시) → 참가자 `GET /media/…` 스트리밍(Range 지원) |
| 재생 동기화 | 방장의 재생/정지/탐색/종료를 서버 시각과 함께 전파 + 4초 하트비트. 참가자는 서버 시계 오차를 보정하고 0.6초 이상 어긋나면 이동, 작으면 배속으로 미세 조정 |
| 늦게 입장 | 입장 즉시 현재 영상·위치로 맞춤 |
| 권한 | 영상 선택·조작은 방장만(서버에서도 검증). 방장이 나가면 다음 사람이 방장 |
| 화질 | 짧은 변이 720px보다 큰 영상은 업로드 직후 720p mp4로 변환(ffmpeg 필요, 없으면 원본) |
| 음성채팅 | WebRTC P2P(메시, 최대 8명). 서버는 연결 정보만 중계 |
| 정리 | 방이 비면 방과 임시 영상 파일 삭제 |

## 테스트

```bash
npm test
```

## 참고 / 한계

- 방 정보는 서버 메모리에만 있어 재시작하면 사라져요.
- 권장 영상 형식: mp4(H.264 + AAC). 기기가 지원하지 않는 코덱은 재생되지 않을 수 있어요.
- 모바일 브라우저가 소리 있는 자동재생을 막으면 "화면을 탭하면 시청이 시작돼요" 안내가 나와요.
- 서로 다른 통신망에서 음성 연결이 안 되면 TURN 서버가 필요할 수 있어요(`public/app.js`의 `ICE`).
- 저작권이 있는 영상은 권리자의 허락 없이 공유하지 마세요.

## 라이선스

MIT
