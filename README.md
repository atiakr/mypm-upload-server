# MyPM 업로드 서버

디스코드 봇 `/첨부` 기능의 **외부 업로드 서버** 구현체입니다.
사내 서버 등 원하는 곳에 컨테이너로 띄우고, MyPM 웹의
**조직 설정 > 디스코드 연동 > 외부 업로드 서버**에 업로드 URL을 등록하면
`/첨부` 파일이 이 서버에 저장됩니다.

스펙: `ws-admin-bot` 레포의 `docs/external-upload-server.md`

## 설치 (권장 — GHCR 이미지, clone 불필요)

미리 빌드된 이미지가 `ghcr.io/atiakr/mypm-upload-server:latest`로 퍼블리시되므로
compose 파일과 환경 파일만 받으면 됩니다:

```bash
mkdir upload-server && cd upload-server

# 1) compose + 환경 파일 다운로드
curl -fsSLO https://raw.githubusercontent.com/atiakr/mypm-upload-server/main/docker-compose.yml
curl -fsSL  https://raw.githubusercontent.com/atiakr/mypm-upload-server/main/.env.example -o .env
#    .env에서 PUBLIC_BASE_URL, UPLOAD_SECRET(권장) 수정

# 2) 실행
docker compose pull && docker compose up -d

# 3) 확인
curl http://localhost:9000/health
```

## 설치 (소스 빌드)

이미지를 직접 빌드하려면 clone 후:

```bash
git clone https://github.com/atiakr/mypm-upload-server.git
cd mypm-upload-server
cp .env.example .env    # PUBLIC_BASE_URL, UPLOAD_SECRET 수정
docker compose up -d --build
```

파일은 `upload_data` 도커 볼륨(`/data`)에 저장됩니다.

## HTTPS (필수)

봇 업로드 페이지가 https라서 업로드 URL도 **반드시 https**여야 합니다
(http면 브라우저가 mixed content로 차단). nginx 등 리버스 프록시 뒤에 두고
`PUBLIC_BASE_URL`에 그 공개 주소를 넣으세요.

> nginx 설정을 직접 만들기 번거로우면 **nginx 포함 일체형 번들**
> [`deploy/https/`](deploy/https/)를 쓰세요 — compose 하나로 TLS 종단까지 해결되며,
> 인증서 발급(DNS-01) 절차도 그 README에 단계별로 정리돼 있습니다.

```nginx
server {
    listen 443 ssl;
    server_name files.example.com;
    # ssl_certificate ...;

    client_max_body_size 0;          # 프록시 자체 용량 제한 해제

    # 모든 엔드포인트가 /mypm/ 아래에 있어 도메인을 다른 서비스와
    # 공유해도 이 location 하나로 라우팅됩니다. (전용 도메인이면 location / 도 무방)
    location /mypm/ {
        proxy_pass http://127.0.0.1:9000;
        proxy_request_buffering off; # 대용량 스트리밍
    }
}
```

## MyPM에 등록

`UPLOAD_SECRET`을 설정했다면 시크릿을 포함한 전체 URL을 등록합니다:

```
https://files.example.com/mypm/upload/<UPLOAD_SECRET>
```

시크릿이 없으면 `https://files.example.com/mypm/upload`.

## 환경변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| `PUBLIC_BASE_URL` | `http://localhost:9000` | 다운로드/미리보기 링크 생성용 공개 주소 (**https**) |
| `ALLOWED_ORIGIN` | `https://files.mypm.kr` | CORS 허용 origin (봇 업로드 페이지) |
| `UPLOAD_SECRET` | (없음) | 설정 시 업로드 경로가 `/upload/<시크릿>` 이 됨 (권장) |
| `MAX_FILE_SIZE` | `0` (무제한) | 최대 파일 크기(바이트) |
| `FILE_TTL_DAYS` | `0` (영구) | 보관 일수. 초과 시 매시간 정리 |
| `STORE_FILENAME` | `token` | 저장 파일명 방식. `token`(랜덤) 또는 `original`(원본명 그대로) |
| `DATA_DIR` | `data` (컨테이너: `/data`) | 파일 저장 경로 |
| `PORT` | `9000` | 리슨 포트 |

### 저장 구조

봇이 업로드 시 `guildId`/`channelId`(멀티파트 필드)를 함께 보내면 파일이
**`<guildId>/<channelId>/` 폴더로 분리 저장**됩니다 (값이 없으면 평면 저장).
파일명은 `STORE_FILENAME`에 따라 결정됩니다:

- `token`(기본): `<랜덤토큰>.ext` — 충돌·특수문자 걱정 없음
- `original`: 원본 파일명 그대로(sanitize 후). 같은 폴더에 동명 파일이 있으면
  확장자 앞에 짧은 토큰을 붙여 구분 (`보고서.txt` → `보고서-a1b2c3.txt`)

메타데이터(`<토큰>.meta.json`)는 `DATA_DIR` 루트에 평면으로 두어 토큰 단건
조회를 빠르게 유지하고, 다운로드/미리보기 조회 키는 두 방식 모두 **토큰**이라
저장 파일명이 무엇이든 안전합니다.

### 삭제

업로드 응답에 파일별 삭제 키가 포함된 `deleteUrl`을 함께 돌려줍니다. 디스코드
카드의 🗑 버튼을 누르면 봇이 이 URL로 `DELETE` 요청을 보내 파일 본체와 메타를
지웁니다. 삭제 키는 다운로드 토큰과 별도로 발급되므로 다운로드 링크만으로는
삭제할 수 없습니다.

## 엔드포인트

| 경로 | 설명 |
|---|---|
| `POST /mypm/upload[/<시크릿>]` | 파일 업로드 (multipart, 필드 `file`) |
| `GET /mypm/download/:token` | 다운로드 (한글 파일명 지원) |
| `GET /mypm/preview/:token` | 이미지 미리보기 (인라인) |
| `DELETE /mypm/delete/:token/:key` | 파일 삭제 (업로드 응답의 `deleteUrl`, 봇이 서버 간 호출) |
| `GET /health` (= `/mypm/health`) | 헬스체크 |
