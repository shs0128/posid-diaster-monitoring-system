const fs = require("fs");
const nodemailer = require("nodemailer");
let webpush = null;
try { webpush = require("web-push"); } catch {}

// 공공데이터포털이 쉬는 연결을 먼저 끊어 'UND_ERR_SOCKET: other side closed'가 나는 문제 방지
// → 연결 재사용(keep-alive)을 끄고 요청마다 새 연결 사용 (undici 미설치 시 기본 동작 유지)
try {
  const { Agent, setGlobalDispatcher } = require("undici");
  setGlobalDispatcher(new Agent({ pipelining: 0, connect: { timeout: 10000 } }));
  console.log("[네트워크] 연결 재사용 비활성화 적용");
} catch {
  console.log("[네트워크] undici 미설치 - 기본 연결 방식 사용");
}

const KMA_API_KEY    = process.env.KMA_API_KEY || "";
const WRN_API_KEY    = process.env.WRN_API_KEY || "";
const AIR_API_KEY    = process.env.AIR_API_KEY || "";
const LIVING_API_KEY = process.env.LIVING_API_KEY || "";
const KMA_HUB_KEY    = process.env.KMA_HUB_KEY || ""; // 기상청 API허브 인증키 (적설 관측)
const GEMINI_API_KEY   = process.env.GEMINI_API_KEY || "";
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";
const PUSH_ADMIN_KEY   = process.env.PUSH_ADMIN_KEY || "";
const PUSH_SERVER_URL  = "https://posid-push.shs87567850.workers.dev";

const FORM_URL = "https://naver.me/x2YpG3Bq";

const CHECKLIST_URLS = {
  HEAT: FORM_URL,
  COLD: FORM_URL,
  RAIN_WIND: FORM_URL,
  DUST: FORM_URL,
  HYGIENE: FORM_URL,
  UV: FORM_URL,
  EMERGENCY: FORM_URL
};

const SITES = [
  {
    name: "당산(본사)", nx: 58, ny: 126, sido: "서울", station: "영등포구", areaNo: "1156000000",
    wrnKeys: ["서울서남권"], wrnParent: "서울", wrnSubKeys: ["서남권", "영등포"]
  },
  {
    name: "영등포", nx: 58, ny: 126, sido: "서울", station: "영등포구", areaNo: "1156000000",
    wrnKeys: ["서울서남권"], wrnParent: "서울", wrnSubKeys: ["서남권", "영등포"]
  },
  {
    name: "부산지사", nx: 97, ny: 74, sido: "부산", station: "광복동", areaNo: "2611000000",
    wrnKeys: ["부산서부"], wrnParent: "부산", wrnSubKeys: ["서부", "중구"], wrnExclude: ["바다"]
  },
  {
    name: "대구지사", nx: 89, ny: 90, sido: "대구", station: "대명동", areaNo: "2720000000",
    wrnKeys: ["대구"], wrnParent: "대구", wrnSubKeys: ["군위제외", "군위 제외", "남구"]
  },
  {
    name: "광주지사", nx: 58, ny: 74, sido: "광주", station: "농성동", areaNo: "1224074500",
    wrnKeys: ["광주"], wrnParent: "전남광주", wrnSubKeys: ["광주", "광주권", "서구", "동구", "남구", "북구", "광산구"], wrnExclude: ["경기"]
  }
];

// 5개 사업장 실제 좌표 (지진 진앙지 거리 계산용)
const SITE_LATLNG = {
  "당산(본사)": [37.5301, 126.8965],
  "영등포":     [37.5162, 126.9065],
  "부산지사":   [35.1031, 129.0355],
  "대구지사":   [35.8530, 128.5905],
  "광주지사":   [35.1520, 126.8495]
};

// 두 좌표 간 직선거리(km) 계산 (Haversine 공식)
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

// 공공데이터포털 전면 접속 장애 감지 (사전 점검 결과)
let DATA_GO_DOWN = false;
const DATA_GO_HOST = "apis.data.go.kr";

// fetch failed의 실제 원인(타임아웃·연결 거부·DNS 등)을 꺼내 로그에 표시
function describeFetchError(e) {
  const c = e?.cause;
  const code = c?.code || c?.errno || "";
  return code ? `${e.message} (${code}${c?.message ? `: ${c.message}` : ""})` : e.message;
}

// ===== Cloudflare Worker 우회 호출 (해외 GitHub에서 국내 정부망 접속이 막힐 때) =====
const KR_API_RE = /^https:\/\/(apis\.data\.go\.kr|apihub\.kma\.go\.kr)\//;
const PROXY_AVAILABLE = Boolean(PUSH_ADMIN_KEY);
let VIA_PROXY = false;          // 사전 점검에서 직접 접속 불가·우회 가능 판정 시 true
const proxyStats = { tried: 0, ok: 0, colo: "" };

async function proxyFetch(url) {
  proxyStats.tried++;
  const res = await fetch(`${PUSH_SERVER_URL}/kma-proxy?url=${encodeURIComponent(url)}`, {
    headers: { Authorization: `Bearer ${PUSH_ADMIN_KEY}` },
    signal: AbortSignal.timeout(25000)
  });
  proxyStats.colo = res.headers.get("x-proxy-colo") || proxyStats.colo;
  // 배치(Placement)가 켜져 있으면 Cloudflare가 cf-placement 헤더로 실제 처리 위치를 알려 줌
  //   remote-ICN = 서울로 옮겨 실행 / local-EWR = 옮기지 않고 요청이 들어온 곳에서 실행
  proxyStats.placement = res.headers.get("cf-placement") || proxyStats.placement || "";
  if (res.headers.get("x-proxy-upstream") === "fail") {
    const body = await res.text().catch(() => "");
    throw new Error(`우회 호출도 실패(Worker ${proxyStats.colo}): ${body.slice(0, 120)}`);
  }
  if (!res.ok) throw new Error(`우회 호출 HTTP ${res.status}`);
  proxyStats.ok++;
  return res;
}

// 공공데이터포털 일시적 통신 장애(fetch failed) 대비 최대 3회 자동 재시도 + 실패 시 Worker 우회 1회
async function fetchWithRetry(url, options = {}, retries = 3, delayMs = 2000) {
  const isKr = KR_API_RE.test(String(url));
  const canProxy = isKr && PROXY_AVAILABLE && (!options.method || options.method === "GET");

  // 사전 점검에서 '직접 불가·우회 가능'으로 판정된 회차는 처음부터 우회
  if (canProxy && VIA_PROXY) {
    let lastErr;
    for (let i = 0; i < 2; i++) {
      try { return await proxyFetch(url); }
      catch (e) { lastErr = e; await new Promise(r => setTimeout(r, delayMs)); }
    }
    throw lastErr;
  }
  // 사전 점검에서 직접·우회 모두 불가로 판정되면 즉시 실패 (시간 낭비 방지)
  if (DATA_GO_DOWN && String(url).includes(DATA_GO_HOST)) {
    throw new Error("공공데이터포털 접속 불가(사전 점검) - 호출 생략");
  }

  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
      if (res.ok) return res;
      throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastErr = new Error(describeFetchError(e));
      if (i === retries - 1) break;
      const sockErr = /SOCKET|ECONNRESET|other side closed/i.test(describeFetchError(e));
      await new Promise(r => setTimeout(r, sockErr ? delayMs * (i + 2) : delayMs));
    }
  }
  // 직접 호출이 끝내 실패하면 Worker 경유로 한 번 더
  if (canProxy) {
    try {
      const res = await proxyFetch(url);
      console.log(`[우회 성공] Worker(${proxyStats.colo}) 경유: ${String(url).split("?")[0]}`);
      return res;
    } catch (e) {
      throw new Error(`${lastErr.message} → ${e.message}`);
    }
  }
  throw lastErr;
}

// 수집 시작 전 공공데이터포털 접속 사전 점검: 실패 시 대기 후 재점검(최대 3회)
// 응답 코드와 관계없이 서버가 '응답'만 하면 접속 가능으로 판단
async function probeDataGo() {
  const waitMs = Number(process.env.PROBE_WAIT_MS || 60000);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await fetch(`https://${DATA_GO_HOST}/`, { method: "GET", signal: AbortSignal.timeout(10000) });
      if (attempt > 1) console.log(`[사전 점검] 공공데이터포털 접속 복구 (${attempt}회차)`);
      return true;
    } catch (e) {
      console.error(`[사전 점검] 공공데이터포털 직접 접속 실패 ${attempt}/3: ${describeFetchError(e)}`);
    }
    // 직접 접속이 안 되면 기다리기 전에 Worker 우회 경로부터 확인
    if (PROXY_AVAILABLE) {
      try {
        await proxyFetch(`https://${DATA_GO_HOST}/1360000/VilageFcstInfoService_2.0/getUltraSrtNcst`);
        VIA_PROXY = true;
        console.log(`[사전 점검] Worker 우회 경로 정상(${proxyStats.colo}) → 이번 회차는 우회 호출로 수집`);
        return true;
      } catch (e) {
        // 404·오류코드 등 '응답'은 받았다면 경로 자체는 살아 있음
        if (/HTTP \d+/.test(e.message) && !/HTTP 5\d\d/.test(e.message)) {
          VIA_PROXY = true;
          console.log(`[사전 점검] Worker 우회 경로 응답 확인(${proxyStats.colo}) → 우회 호출로 수집`);
          return true;
        }
        console.error(`[사전 점검] Worker 우회도 실패: ${e.message}`);
      }
    }
    if (attempt < 3) await new Promise(r => setTimeout(r, waitMs));
  }
  return false;
}

function getKstDate(offsetMs = 0) {
  return new Date(Date.now() + 9 * 60 * 60 * 1000 + offsetMs);
}

// 공공데이터포털 인증키 처리: 이미 인코딩된 'Encoding 키'(% 포함)는 그대로, 'Decoding 키'만 인코딩 (이중 인코딩 방지)
function svcKey(key) {
  return /%[0-9A-Fa-f]{2}/.test(key) ? key : encodeURIComponent(key);
}

// 기상청 API 공통 조회: 오류 원인(오류코드·XML 오류응답·통신실패)을 로그에 남기고 실패 시 null 반환
async function fetchKmaJson(url, label) {
  try {
    const res = await fetchWithRetry(url);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      const reason = (text.match(/<returnAuthMsg>([^<]+)<\/returnAuthMsg>/) || text.match(/<resultMsg>([^<]+)<\/resultMsg>/) || [])[1];
      console.error(`[${label}] JSON 아님(오류 응답)${reason ? ` - ${reason}` : ""}:`, text.slice(0, 200).replace(/\s+/g, " "));
      return null;
    }
    const code = json?.response?.header?.resultCode;
    if (code && code !== "00") {
      console.error(`[${label}] 기상청 오류코드 ${code}: ${json?.response?.header?.resultMsg || ""}`);
      return null;
    }
    return json;
  } catch (e) {
    console.error(`[${label}] 통신 실패:`, e.message);
    return null;
  }
}

// 같은 격자(nx,ny)를 쓰는 사업장(당산·영등포)은 한 번만 호출 (호출량·실패 확률 절감)
const kmaCallCache = new Map();
function cachedCall(key, fn) {
  if (!kmaCallCache.has(key)) kmaCallCache.set(key, fn());
  return kmaCallCache.get(key);
}

const KMA_FAIL_THRESHOLD = 2; // 기상청 수집 연속 실패 허용 횟수 (이 횟수에 도달해야 '수집실패' 표시)
const EQ_EXPIRE_HOURS = 6; // 지진 경보 유효시간 (6시간)

const ROMAN_TO_MMI = {
  "Ⅰ": 1, "Ⅱ": 2, "Ⅲ": 3, "Ⅳ": 4, "Ⅴ": 5, "Ⅵ": 6, "Ⅶ": 7, "Ⅷ": 8, "Ⅸ": 9, "Ⅹ": 10,
  "I": 1, "II": 2, "III": 3, "IV": 4, "V": 5, "VI": 6, "VII": 7, "VIII": 8, "IX": 9, "X": 10
};
// 어떤 항목이 기준을 넘었는지 문구에 수치와 함께 표시 (예: "초미세먼지(PM2.5 38)")
function dustLabel(air, pm10Lim, pm25Lim) {
  const over10 = typeof air.pm10 === "number" && air.pm10 >= pm10Lim;
  const over25 = typeof air.pm25 === "number" && air.pm25 >= pm25Lim;
  if (over10 && over25) return `미세먼지(PM10 ${air.pm10}·PM2.5 ${air.pm25})`;
  if (over25) return `초미세먼지(PM2.5 ${air.pm25})`;
  return `미세먼지(PM10 ${air.pm10})`;
}

const MMI_TO_ROMAN = ["", "Ⅰ", "Ⅱ", "Ⅲ", "Ⅳ", "Ⅴ", "Ⅵ", "Ⅶ", "Ⅷ", "Ⅸ", "Ⅹ"];

// 기상청 계기진도 문자열(inT)에서 해당 시·도 진도 추출 (예: "최대진도 Ⅳ(경북), Ⅲ(대구,부산)")
function parseSiteMmi(inT, sido) {
  if (!inT || !sido) return null;
  const regex = /([ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+|X|IX|VIII|VII|VI|IV|V|III|II|I|\d+)\s*\(([^)]+)\)/g;
  let match;
  let maxMmi = null;
  while ((match = regex.exec(inT)) !== null) {
    const rawNum = match[1].trim();
    const regions = match[2];
    if (regions.includes(sido)) {
      const val = ROMAN_TO_MMI[rawNum] || parseInt(rawNum, 10);
      if (!isNaN(val) && (maxMmi === null || val > maxMmi)) {
        maxMmi = val;
      }
    }
  }
  return maxMmi;
}

// 사업장별 지진 위기경보 판정 (1순위: 기상청 계기진도 / 2순위: 진도 누락 시 규모·거리 보수적 보조판정)
function evaluateEqRiskForSite(earthquake, site, distKm) {
  const mmi = parseSiteMmi(earthquake.inT, site.sido);

  if (mmi !== null) {
    const roman = MMI_TO_ROMAN[mmi] || String(mmi);
    if (mmi >= 5) {
      return {
        mmi, mmiLabel: `진도 ${roman}`, level: "심각", color: "#ef4444", badge: "bg-red",
        action: `지진 심각(계기진도 ${roman} · 규모 ${earthquake.mag} · ${distKm}km) - 즉시 대피 및 승강기·가스·전기 차단`
      };
    }
    if (mmi === 4) {
      return {
        mmi, mmiLabel: `진도 ${roman}`, level: "경계", color: "#f97316", badge: "bg-orange",
        action: `지진 경계(계기진도 ${roman} · 규모 ${earthquake.mag} · ${distKm}km) - 시설물·균열·승강기 긴급점검`
      };
    }
    if (mmi === 3) {
      return {
        mmi, mmiLabel: `진도 ${roman}`, level: "주의", color: "#eab308", badge: "bg-yellow",
        action: `지진 주의(계기진도 ${roman} · 규모 ${earthquake.mag} · ${distKm}km) - 실내 흔들림 감지 및 여진 대비`
      };
    }
    return { mmi, mmiLabel: `진도 ${roman}`, level: "관심", color: "#3b82f6", badge: "bg-blue", action: null };
  }

  // 계기진도(inT) 미제공 속보일 때만 규모·거리 보수적 보조 판정
  if (earthquake.mag >= 5.0 && distKm <= 100) {
    return {
      mmi: null, mmiLabel: "진도 미제공", level: "심각", color: "#ef4444", badge: "bg-red",
      action: `지진 심각(규모 ${earthquake.mag} · ${distKm}km) - 즉시 대피 및 승강기·가스·전기 차단`
    };
  }
  if (earthquake.mag >= 4.5 && distKm <= 80) {
    return {
      mmi: null, mmiLabel: "진도 미제공", level: "경계", color: "#f97316", badge: "bg-orange",
      action: `지진 경계(규모 ${earthquake.mag} · ${distKm}km) - 시설물·균열·승강기 긴급점검`
    };
  }
  if (earthquake.mag >= 3.5 && distKm <= 60) {
    return {
      mmi: null, mmiLabel: "진도 미제공", level: "주의", color: "#eab308", badge: "bg-yellow",
      action: `지진 주의(규모 ${earthquake.mag} · ${distKm}km) - 흔들림 감지 주의 및 여진 대비`
    };
  }
  return { mmi: null, mmiLabel: "영향 없음", level: "관심", color: "#3b82f6", badge: "bg-blue", action: null };
}

// 1) 기상청 지진정보 조회 (최근 6시간 이내 국내 규모 2.5 이상)
async function fetchLatestEarthquake() {
  if (!KMA_API_KEY) return null;
  try {
    const now = getKstDate();
    const prev = getKstDate(-24 * 60 * 60 * 1000);
    const toStr = now.toISOString().slice(0, 10).replace(/-/g, "");
    const fromStr = prev.toISOString().slice(0, 10).replace(/-/g, "");

    const url = `https://apis.data.go.kr/1360000/EqkInfoService/getEqkMsg`
      + `?serviceKey=${svcKey(KMA_API_KEY)}`
      + `&numOfRows=50&pageNo=1&dataType=JSON&fromTmFc=${fromStr}&toTmFc=${toStr}`;

    const res = await fetchWithRetry(url);
    const json = await res.json();
    const items = json?.response?.body?.items?.item || [];
    // 응답 정렬 순서와 관계없이 '최근 발생 → 같은 지진이면 최신 발표(속보 → 상세 수정)' 순으로 정렬
    const list = (Array.isArray(items) ? items : [items])
      .filter(Boolean)
      .sort((a, b) => String(b.tmEqk || "").localeCompare(String(a.tmEqk || "")) || String(b.tmFc || "").localeCompare(String(a.tmFc || "")));

    // 국내 영향권(위도 32~40, 경도 123~132) & 규모 2.5 이상 & 6시간 이내 최신 1건 추출
    const domestic = list.find(it => {
      const lat = Number(it.lat), lon = Number(it.lon), mag = Number(it.mt);
      if (!(lat >= 32 && lat <= 40 && lon >= 123 && lon <= 132 && mag >= 2.5)) return false;
      const tm = String(it.tmEqk || "");
      if (tm.length < 12) return false;
      const eqDate = new Date(`${tm.slice(0, 4)}-${tm.slice(4, 6)}-${tm.slice(6, 8)}T${tm.slice(8, 10)}:${tm.slice(10, 12)}:00+09:00`);
      const elapsedMs = Date.now() - eqDate.getTime();
      return elapsedMs >= 0 && elapsedMs <= EQ_EXPIRE_HOURS * 60 * 60 * 1000;
    });
    if (!domestic) return null;

    const tm = String(domestic.tmEqk || "");
    const formattedTime = `${tm.slice(0, 4)}-${tm.slice(4, 6)}-${tm.slice(6, 8)} ${tm.slice(8, 10)}:${tm.slice(10, 12)}`;
    const isoTime = `${tm.slice(0, 4)}-${tm.slice(4, 6)}-${tm.slice(6, 8)}T${tm.slice(8, 10)}:${tm.slice(10, 12)}:00+09:00`;

    console.log(`[지진] 감지: ${formattedTime} ${domestic.loc || ""} 규모 ${domestic.mt}${domestic.inT ? ` · ${domestic.inT}` : ""}`);
    return {
      id: tm.slice(0, 14),
      mag: Number(domestic.mt),
      loc: domestic.loc || "국내 지진 발생",
      lat: Number(domestic.lat),
      lon: Number(domestic.lon),
      inT: domestic.inT || "",
      time: formattedTime,
      isoTime
    };
  } catch (e) {
    console.log("[지진] 지진정보 조회 실패(이번 회차 지진 판정 생략):", e.message);
    return null;
  }
}

// 2) 기상청 태풍정보 조회 (현재 위치 + 예상 진로)
async function fetchActiveTyphoon() {
  if (!KMA_API_KEY) return null;
  try {
    const now = getKstDate();
    const prev = getKstDate(-48 * 60 * 60 * 1000);
    const toStr = now.toISOString().slice(0, 10).replace(/-/g, "");
    const fromStr = prev.toISOString().slice(0, 10).replace(/-/g, "");

    const infoUrl = `https://apis.data.go.kr/1360000/TyphoonInfoService/getTyphoonInfo`
      + `?serviceKey=${svcKey(KMA_API_KEY)}`
      + `&numOfRows=50&pageNo=1&dataType=JSON&fromTmFc=${fromStr}&toTmFc=${toStr}`;

    const res = await fetchWithRetry(infoUrl);
    const json = await res.json();
    const items = json?.response?.body?.items?.item || [];
    const list = Array.isArray(items) ? items : [items];
    const valid = list.filter(it => it && it.typName && it.typLat && it.typLon);
    if (valid.length === 0) return null;

    // 응답 정렬 순서에 의존하지 않도록 발표시각(tmFc) 최신순으로 정렬해 가장 최근 발표를 사용
    valid.sort((a, b) => String(b.tmFc || "").localeCompare(String(a.tmFc || "")));
    const latest = valid[0];

    // 최근 48시간 조회 범위라 소멸·약화된 태풍의 마지막 발표가 남을 수 있음 → 12시간 넘게 새 발표가 없으면 종료로 간주
    const tm = String(latest.tmFc || "");
    if (tm.length >= 12) {
      const tmKstMs = Date.UTC(+tm.slice(0, 4), +tm.slice(4, 6) - 1, +tm.slice(6, 8), +tm.slice(8, 10), +tm.slice(10, 12)) - 9 * 3600 * 1000;
      if (Date.now() - tmKstMs > 12 * 3600 * 1000) {
        console.log(`[태풍] ${latest.typName} 마지막 발표(${tm})가 12시간 이상 지나 종료된 것으로 처리`);
        return null;
      }
    }
    const points = [{
      lat: Number(latest.typLat),
      lon: Number(latest.typLon),
      time: "현재 위치",
      wind: Number(latest.typWs || 0),
      rad: Number(latest.typ15 || 200),
      type: "curr"
    }];

    // 예상 경로 조회 (getTyphoonFcst)
    if (latest.tmFc && latest.typSeq) {
      const fcstUrl = `https://apis.data.go.kr/1360000/TyphoonInfoService/getTyphoonFcst`
        + `?serviceKey=${svcKey(KMA_API_KEY)}`
        + `&numOfRows=10&pageNo=1&dataType=JSON&tmFc=${latest.tmFc}&typSeq=${latest.typSeq}`;

      const fRes = await fetchWithRetry(fcstUrl);
      const fJson = await fRes.json();
      const fItems = fJson?.response?.body?.items?.item || [];
      const fList = Array.isArray(fItems) ? fItems : [fItems];
      fList.forEach(fp => {
        if (fp.fcstLat && fp.fcstLon) {
          const ft = String(fp.fcstTm || "");
          const timeLabel = ft.length >= 10
            ? `${ft.slice(4, 6)}/${ft.slice(6, 8)} ${ft.slice(8, 10)}시 예상`
            : "예상 위치";
          points.push({
            lat: Number(fp.fcstLat),
            lon: Number(fp.fcstLon),
            time: timeLabel,
            wind: Number(fp.fcstWs || 0),
            rad: Number(fp.fcst15 || 200),
            type: "fcst"
          });
        }
      });
    }

    return {
      name: `제${latest.typSeq}호 태풍 ${latest.typName}`,
      points
    };
  } catch (e) {
    console.log("태풍정보 조회 생략:", e.message);
    return null;
  }
}

function calcFeelsLike(temp, reh, windMs) {
  if (typeof temp !== "number") return "-";
  const month = getKstDate().getUTCMonth() + 1;

  if ((month >= 10 || month <= 4) && temp <= 10 && windMs >= 1.3) {
    const v = windMs * 3.6;
    const wc = 13.12 + 0.6215 * temp - 11.37 * Math.pow(v, 0.16) + 0.3965 * temp * Math.pow(v, 0.16);
    return Number(wc.toFixed(1));
  }

  if (typeof reh === "number") {
    const tw = temp * Math.atan(0.151977 * Math.pow(reh + 8.313659, 0.5))
      + Math.atan(temp + reh) - Math.atan(reh - 1.676331)
      + 0.00391838 * Math.pow(reh, 1.5) * Math.atan(0.023101 * reh) - 4.686035;
    const at = -0.2442 + 0.55399 * tw + 0.45535 * temp - 0.0022 * tw * tw + 0.00278 * tw * temp + 3.0;
    return Number(at.toFixed(1));
  }
  return temp;
}

async function fetchKmaWeather(nx, ny) {
  return cachedCall(`wx_${nx}_${ny}`, () => fetchKmaWeatherRaw(nx, ny));
}

async function fetchKmaWeatherRaw(nx, ny) {
  const failed = { temp: "-", reh: "-", rain: 0, wind: 0, feelsLike: "-", sky: 1, pty: 0, dataOk: false, source: "none" };
  if (!KMA_API_KEY) return failed;
  const target = getKstDate(-60 * 60 * 1000);
  const yyyy = target.getUTCFullYear();
  const mm = String(target.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(target.getUTCDate()).padStart(2, "0");
  const hh = String(target.getUTCHours()).padStart(2, "0");

  const ncstUrl = `https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getUltraSrtNcst`
    + `?serviceKey=${svcKey(KMA_API_KEY)}`
    + `&numOfRows=10&pageNo=1&dataType=JSON`
    + `&base_date=${yyyy}${mm}${dd}&base_time=${hh}00&nx=${nx}&ny=${ny}`;

  const fcstUrl = `https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getUltraSrtFcst`
    + `?serviceKey=${svcKey(KMA_API_KEY)}`
    + `&numOfRows=60&pageNo=1&dataType=JSON`
    + `&base_date=${yyyy}${mm}${dd}&base_time=${hh}30&nx=${nx}&ny=${ny}`;

  let temp = "-", reh = "-", rain = 0, wind = 0, pty = 0, sky = 1;
  let source = "ncst";

  try {
    const [ncstRes, fcstRes] = await Promise.all([
      fetchKmaJson(ncstUrl, `초단기실황 ${nx},${ny}`),
      fetchKmaJson(fcstUrl, `초단기예보 ${nx},${ny}`)
    ]);

    const ncstItems = ncstRes?.response?.body?.items?.item || [];
    ncstItems.forEach(item => {
      if (item.category === "T1H") temp = parseFloat(item.obsrValue);
      if (item.category === "REH") reh = parseFloat(item.obsrValue);
      if (item.category === "RN1") rain = parseFloat(item.obsrValue);
      if (item.category === "WSD") wind = parseFloat(item.obsrValue);
      if (item.category === "PTY") pty = parseInt(item.obsrValue, 10) || 0;
    });

    const fcstItems = fcstRes?.response?.body?.items?.item || [];
    // 초단기예보는 6시간치가 섞여 있으므로 가장 가까운 예보시각 값만 사용
    const firstTime = fcstItems.map(it => `${it.fcstDate}${it.fcstTime}`).sort()[0];
    const nearest = fcstItems.filter(it => `${it.fcstDate}${it.fcstTime}` === firstTime);
    const pick = (cat) => nearest.find(it => it.category === cat)?.fcstValue;

    if (pick("SKY")) sky = parseInt(pick("SKY"), 10) || 1;
    if (pty === 0 && pick("PTY")) pty = parseInt(pick("PTY"), 10) || 0;

    // [대체 1단계] 실황 실패 시 초단기예보(가장 가까운 시각) 값으로 대체
    if (typeof temp !== "number" || isNaN(temp)) {
      const t1h = parseFloat(pick("T1H"));
      if (!isNaN(t1h)) {
        temp = t1h;
        const fReh = parseFloat(pick("REH"));
        const fWsd = parseFloat(pick("WSD"));
        const fRn1 = parseKmaAmount(pick("RN1"));
        if (!isNaN(fReh)) reh = fReh;
        if (!isNaN(fWsd)) wind = fWsd;
        rain = fRn1;
        source = "fcst";
        console.log(`[${nx},${ny}] 실황 수집 실패 → 초단기예보 값으로 대체`);
      }
    }

    const dataOk = (typeof temp === "number" && !isNaN(temp));
    if (!dataOk) return failed;
    return { temp, reh, rain, wind, feelsLike: calcFeelsLike(temp, reh, wind), sky, pty, dataOk, source };
  } catch (e) {
    console.error("기상청 API 오류:", e.message);
    return failed;
  }
}

// ===== 기상청 API허브 적설 관측 (kma_snow1.php) =====
// sd=tot: 현재 쌓여 있는 전체 적설 / sd=day: 오늘 새로 쌓인 일신적설
// snow=2(모든 지점)로 받아 관측소 위경도로 사업장별 최근접 관측소를 자동 선택
const SNOW_MAX_DIST_KM = 30; // 이보다 먼 관측소만 있으면 '관측 없음' 처리

// 기상청 API허브 일부 지점명이 다른 인코딩(EUC-KR)으로 내려와 깨지는 문제 보정
// (예: 156 광주 → '愿묒＜') : 정상 한글이 아니면 알려진 지점명 → '관측소 번호' 순으로 대체
const KNOWN_SNOW_STN = {
  "108": "서울", "116": "관악", "119": "수원", "112": "인천",
  "159": "부산", "160": "부산(레이더)", "143": "대구", "156": "광주", "165": "목포"
};
function cleanStnName(stn, name) {
  const n = String(name || "").trim();
  const looksOk = n && /^[\uAC00-\uD7A3\s()\[\]0-9A-Za-z·.-]+$/.test(n);
  if (KNOWN_SNOW_STN[stn]) return KNOWN_SNOW_STN[stn]; // 사업장 인근 주요 지점은 항상 확정 이름 사용
  return looksOk ? n : `관측소 ${stn}`;
}

function toNum(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(String(v).trim());
  return isNaN(n) || n < 0 ? null : n; // 결측(-9, -99 등)은 null
}

// API허브 응답(JSON 또는 CSV/공백 구분)을 [{stn, name, lat, lon, val}] 로 통일
function parseSnowRows(text) {
  const rows = [];
  const norm = (k) => String(k).toUpperCase().replace(/[\s_]/g, "");
  const pick = (obj, keys) => {
    for (const k of Object.keys(obj)) if (keys.includes(norm(k))) return obj[k];
    return undefined;
  };
  const fromObj = (o) => {
    const val = pick(o, ["SDTOT", "SD", "SDDAY"]);
    rows.push({
      stn: String(pick(o, ["STNID", "STN"]) ?? "").trim(),
      name: cleanStnName(String(pick(o, ["STNID", "STN"]) ?? "").trim(), pick(o, ["STNKO", "STNNM"])),
      lat: Number(pick(o, ["LAT"])),
      lon: Number(pick(o, ["LON"])),
      val: toNum(val)
    });
  };

  // 1) JSON
  try {
    const json = JSON.parse(text);
    const findArr = (x) => {
      if (Array.isArray(x)) return x;
      if (x && typeof x === "object") for (const v of Object.values(x)) { const a = findArr(v); if (a) return a; }
      return null;
    };
    const arr = findArr(json) || [];
    arr.forEach(o => { if (o && typeof o === "object") fromObj(o); });
    return rows.filter(r => r.stn && !isNaN(r.lat) && !isNaN(r.lon));
  } catch {}

  // 2) CSV / 등간격 텍스트 (# 주석줄의 헤더가 있으면 사용, 없으면 명세 순서 TM,STN_ID,STN_KO,LON,LAT,STN_SP,SD)
  const lines = String(text).split(/\r?\n/);
  let header = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith("#7777") ) continue;
    if (t.startsWith("#")) {
      const cols = t.replace(/^#+/, "").split(/[,\s]+/).filter(Boolean).map(norm);
      if (cols.includes("TM") && (cols.includes("LAT") || cols.includes("STNID") || cols.includes("STN"))) header = cols;
      continue;
    }
    const cells = t.includes(",") ? t.split(",").map(c => c.trim()) : t.split(/\s+/);
    const cols = header || ["TM", "STNID", "STNKO", "LON", "LAT", "STNSP", "SD"];
    const o = {};
    cols.forEach((c, i) => { o[c] = cells[i]; });
    // 헤더가 'STN ID'처럼 띄어 쓰여 열이 밀리는 경우 대비: 숫자 위경도로 검증
    fromObj(o);
  }
  return rows.filter(r => r.stn && !isNaN(r.lat) && !isNaN(r.lon) && Math.abs(r.lat) <= 90 && Math.abs(r.lon) <= 180);
}

// API허브가 해외 경로에서 시간 초과되면 같은 회차의 남은 적설 조회는 건너뜀(수집 시간 절약)
let HUB_DOWN = false;

async function fetchSnowRows(sd) {
  const fmt = (d) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}${String(d.getUTCHours()).padStart(2, "0")}00`;
  // snow=0: 기상청이 '적설이 있는 지점만' 반환 → 응답이 정상이면 목록에 없는 곳은 적설 없음(0cm)
  // 정시 자료가 아직 없을 수 있어 이번 정시 → 직전 정시 순으로 시도
  for (const offsetH of [0, -1]) {
    if (HUB_DOWN) return null;
    const tm = fmt(getKstDate(offsetH * 60 * 60 * 1000));
    const url = `https://apihub.kma.go.kr/api/typ01/url/kma_snow1.php?sd=${sd}&tm=${tm}&snow=0&disp=1&help=0&authKey=${encodeURIComponent(KMA_HUB_KEY)}`;
    try {
      const res = await fetchWithRetry(url, {}, 2, 2000);
      const text = await res.text();
      const trimmed = text.trim();
      // 인증 오류 등은 정상 응답으로 보지 않음
      if (/인증|authKey|unauthori|invalid|error/i.test(trimmed) && !/^[\[{]/.test(trimmed)) {
        console.error(`[적설관측 ${sd} ${tm}] 오류 응답:`, trimmed.slice(0, 200).replace(/\s+/g, " "));
        continue;
      }
      let jsonOk = false;
      try { JSON.parse(trimmed); jsonOk = true; } catch {}
      const rows = parseSnowRows(text).filter(r => r.val !== null && r.val > 0);
      // 정상 응답(JSON이거나 표 형식)이면 지점이 0개여도 '전국 적설 없음'으로 성공 처리
      if (jsonOk || rows.length > 0 || /#START7777|#7777END/.test(trimmed) || trimmed === "") {
        return { tm, rows, raw: text };
      }
      console.log(`[적설관측 ${sd} ${tm}] 해석할 수 없는 응답:`, trimmed.slice(0, 200).replace(/\s+/g, " "));
    } catch (e) {
      console.error(`[적설관측 ${sd} ${tm}] 조회 실패: ${e.message}`);
      if (/timeout|abort|fetch failed|UND_ERR|우회/i.test(e.message)) {
        HUB_DOWN = true;
        console.log("[적설관측] API허브 접속 불가로 이번 회차 적설 조회를 중단합니다 (직전 관측값 최대 3시간 유지)");
      }
    }
  }
  return null;
}

// ===== 기상청 API허브 AWS 매분 관측 (기온·습도·풍속·1시간 강수) =====
// 초단기실황은 1시간에 한 번(정시 관측, 40분 이후 제공)이라 화면 값이 1~2시간 묵음
// → 수집 시점 몇 분 전의 실제 관측값으로 덮어씀. 실패하면 기존 초단기실황 값을 그대로 사용
// 사업장별 관측소: 앞 번호부터 시도 (510 영등포 AWS → 108 서울 / 159 부산 / 143 대구 / 156 광주)
const AWS_STATIONS = {
  "당산(본사)": [510, 108],
  "영등포": [510, 108],
  "부산지사": [159],
  "대구지사": [143],
  "광주지사": [156]
};
const AWS_DEFAULT_COLS = ["YYMMDDHHMI", "STN", "WD1", "WS1", "WDS", "WSS", "WD10", "WS10", "TA", "RE", "RN-15m", "RN-60m", "RN-12H", "RN-DAY", "HM", "PA", "PS", "TD"];

function parseAwsMinute(text) {
  const lines = String(text || "").split(/\r?\n/);
  let cols = null;
  for (const line of lines) {
    if (!line.startsWith("#")) continue;
    const toks = line.replace(/^#+/, "").trim().split(/[\s,]+/).filter(Boolean);
    if (toks.includes("STN") && toks.includes("TA")) cols = toks;
  }
  cols = cols || AWS_DEFAULT_COLS;
  const idx = (name) => cols.findIndex(c => c.toUpperCase() === name.toUpperCase());
  const iT = idx("YYMMDDHHMI") >= 0 ? idx("YYMMDDHHMI") : 0;
  const iS = idx("STN"), iTA = idx("TA"), iHM = idx("HM"), iWS = idx("WS10"), iRN = idx("RN-60m");
  const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > -50 ? n : null; }; // -99 등 결측값 제외
  const map = {};
  for (const line of lines) {
    if (!line.trim() || line.startsWith("#")) continue;
    const f = line.split(/[\s,]+/).map(x => x.trim()).filter(x => x !== "");
    if (f.length <= iTA) continue;
    const stn = Number(f[iS]);
    if (!Number.isFinite(stn)) continue;
    map[stn] = {
      tm: f[iT],
      ta: num(f[iTA]),
      hm: iHM >= 0 ? num(f[iHM]) : null,
      ws: iWS >= 0 ? num(f[iWS]) : null,
      rn60: iRN >= 0 ? num(f[iRN]) : null
    };
  }
  return map;
}

async function fetchAwsMinute() {
  if (!KMA_HUB_KEY) return null;
  const fmt = (d) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}`;
  // 관측 직후 1~2분은 아직 안 올라올 수 있어 2분 전 → 5분 전 → 10분 전 순으로 시도
  for (const backMin of [2, 5, 10]) {
    if (HUB_DOWN) return null;
    const tm = fmt(getKstDate(-backMin * 60 * 1000));
    const url = `https://apihub.kma.go.kr/api/typ01/cgi-bin/url/nph-aws2_min?tm2=${tm}&stn=0&disp=1&help=1&authKey=${encodeURIComponent(KMA_HUB_KEY)}`;
    try {
      const res = await fetchWithRetry(url, {}, 2);
      const text = await res.text();
      if (/인증|unauthori|invalid key|error/i.test(text.slice(0, 300)) && !/STN/.test(text.slice(0, 2000))) {
        console.log(`[AWS 관측] 인증 또는 요청 오류: ${text.slice(0, 120).replace(/\s+/g, " ")}`);
        return null;
      }
      const map = parseAwsMinute(text);
      const valid = Object.values(map).filter(v => v.ta !== null).length;
      if (valid > 0) return { tm, map };
    } catch (e) {
      // 401·403 = 인증키에 이 API 사용 권한이 없음(활용신청 필요) → 재시도 무의미, 적설 조회에는 영향 주지 않음
      if (/HTTP 40[13]/.test(e.message)) {
        console.log("[AWS 관측] 접근 거부(HTTP 403): 기상청 API허브에서 'AWS 매분자료' 활용신청이 필요합니다");
        return null;
      }
      console.log(`[AWS 관측] ${tm} 조회 실패: ${e.message}`);
      if (/timeout|abort|fetch failed|UND_ERR/i.test(e.message)) { HUB_DOWN = true; return null; }
    }
  }
  return null;
}

function pickAwsForSite(aws, siteName) {
  if (!aws) return null;
  for (const stn of (AWS_STATIONS[siteName] || [])) {
    const v = aws.map[stn];
    if (v && v.ta !== null) return { stn, ...v };
  }
  return null;
}

// 초단기실황 값 위에 AWS 매분 관측을 덮어씀 (하늘상태·강수형태는 기상청 실황/예보 값 유지)
function mergeAwsWeather(rawW, a) {
  if (!a) return rawW;
  const temp = a.ta;
  const reh = a.hm !== null ? a.hm : (typeof rawW.reh === "number" ? rawW.reh : null);
  const wind = a.ws !== null ? a.ws : (typeof rawW.wind === "number" ? rawW.wind : 0);
  const rain = a.rn60 !== null ? a.rn60 : (typeof rawW.rain === "number" ? rawW.rain : 0);
  let pty = Number(rawW.pty || 0);
  if (!rawW.dataOk) pty = rain > 0 ? (temp <= 0 ? 3 : 1) : 0;
  const tmStr = String(a.tm || "");
  const obsHHMM = tmStr.length >= 12 ? `${tmStr.slice(8, 10)}:${tmStr.slice(10, 12)}` : "";
  return {
    ...rawW,
    temp, reh: reh ?? "-", wind, rain, pty,
    feelsLike: calcFeelsLike(temp, reh ?? 50, wind),
    dataOk: true,
    source: "aws",
    awsStn: a.stn,
    awsObsTime: obsHHMM,
    hourlyTemp: typeof rawW.temp === "number" ? rawW.temp : null
  };
}

// 적설 조회 실패 시 직전 관측값을 최대 3시간 유지 (적설은 천천히 변해 짧은 공백은 직전값이 더 정확)
const SNOW_HOLD_HOURS = 3;
function pickSnowObs(current, prevSite, prevUpdatedAt) {
  if (current) return current;
  const prev = prevSite && prevSite.snowObs;
  if (!prev || typeof prev.depth !== "number") return null;
  // heldFrom = 마지막으로 실제 관측에 성공한 수집 시각
  const since = prev.heldFrom || prevUpdatedAt || null;
  if (!since) return null;
  {
    const m = String(since).match(/(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/);
    if (m) {
      const baseMs = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+09:00`);
      if (Date.now() - baseMs > SNOW_HOLD_HOURS * 3600 * 1000) return null;
    }
  }
  return { ...prev, heldFrom: since };
}

// 사업장별 적설: 반경 30km 내 '적설 있는' 최근접 관측소 값, 없으면 0cm(적설 없음)
// 조회 자체가 실패하면 {} → 화면은 '-'(자료 없음) + 예보값만 표시
async function fetchSnowObsBySite() {
  if (!KMA_HUB_KEY) return {};
  const [tot, day] = await Promise.all([fetchSnowRows("tot"), fetchSnowRows("day")]);
  if (!tot) return {};

  const nearest = (rows, lat, lon) => {
    let best = null;
    rows.forEach(r => {
      const d = haversineKm(lat, lon, r.lat, r.lon);
      if (d <= SNOW_MAX_DIST_KM && (!best || d < best.distKm)) best = { ...r, distKm: d };
    });
    return best;
  };

  const out = {};
  Object.entries(SITE_LATLNG).forEach(([site, [lat, lon]]) => {
    const b = nearest(tot.rows, lat, lon);
    const d = day ? nearest(day.rows, lat, lon) : null;
    out[site] = b
      ? { depth: b.val, today: d ? d.val : 0, stn: b.stn, stnName: b.name || `지점 ${b.stn}`, distKm: b.distKm, tm: tot.tm, noSnow: false }
      : { depth: 0, today: d ? d.val : (day ? 0 : null), stn: null, stnName: null, distKm: null, tm: tot.tm, noSnow: true };
  });

  console.log(`[적설관측] 기준 ${tot.tm} · 전국 적설 지점 ${tot.rows.length}곳 · ` +
    Object.entries(out).map(([k, v]) => v.noSnow ? `${k} 0cm(반경 ${SNOW_MAX_DIST_KM}km 적설 없음)` : `${k}→${v.stnName}(${v.distKm}km) ${v.depth}cm`).join(" / "));
  return out;
}

// 기상청 공식 단기예보(getVilageFcst) 기반 향후 24시간 예측 분석
function parseKmaAmount(val) {
  val = val === undefined || val === null ? "" : String(val);
  if (!val || val.includes("없음") || val.includes("강수없음")) return 0;
  if (val.includes("미만")) return 0.5;
  const num = parseFloat(String(val).replace(/[^0-9.]/g, ""));
  return isNaN(num) ? 0 : num;
}

async function fetchKmaForecast(nx, ny) {
  return cachedCall(`fc_${nx}_${ny}`, () => fetchKmaForecastRaw(nx, ny));
}

async function fetchKmaForecastRaw(nx, ny) {
  if (!KMA_API_KEY) return { cls: "fc-safe", text: "24h 예보: API 키 미설정" };

  // 단기예보 발표 시각: 02, 05, 08, 11, 14, 17, 20, 23시 (+10분 이후 제공)
  const kst = getKstDate(-15 * 60 * 1000);
  const baseHours = [2, 5, 8, 11, 14, 17, 20, 23];
  let h = kst.getUTCHours();
  let targetDate = kst;
  let baseHour = [...baseHours].reverse().find(bh => bh <= h);

  if (baseHour === undefined) {
    baseHour = 23;
    targetDate = getKstDate(-15 * 60 * 1000 - 24 * 60 * 60 * 1000);
  }

  const baseDate = `${targetDate.getUTCFullYear()}${String(targetDate.getUTCMonth() + 1).padStart(2, "0")}${String(targetDate.getUTCDate()).padStart(2, "0")}`;
  const baseTime = `${String(baseHour).padStart(2, "0")}00`;

  const url = `https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getVilageFcst`
    + `?serviceKey=${svcKey(KMA_API_KEY)}`
    + `&numOfRows=350&pageNo=1&dataType=JSON`
    + `&base_date=${baseDate}&base_time=${baseTime}&nx=${nx}&ny=${ny}`;

  try {
    const data = await fetchKmaJson(url, `단기예보 ${nx},${ny}`);
    if (!data) return { cls: "fc-safe", text: "기상청 24h 예보: 일시 조회 지연" };
    const items = data?.response?.body?.items?.item || [];
    if (items.length === 0) return { cls: "fc-safe", text: "24h 예보: 데이터 준비 중" };

    const nowKst = getKstDate();
    const nowKey = `${nowKst.getUTCFullYear()}${String(nowKst.getUTCMonth() + 1).padStart(2, "0")}${String(nowKst.getUTCDate()).padStart(2, "0")}${String(nowKst.getUTCHours()).padStart(2, "0")}00`;
    const limitKst = getKstDate(24 * 60 * 60 * 1000);
    const limitKey = `${limitKst.getUTCFullYear()}${String(limitKst.getUTCMonth() + 1).padStart(2, "0")}${String(limitKst.getUTCDate()).padStart(2, "0")}${String(limitKst.getUTCHours()).padStart(2, "0")}00`;

    const byTime = {};
    items.forEach(it => {
      const key = `${it.fcstDate}${it.fcstTime}`;
      if (key < nowKey || key > limitKey) return;
      if (!byTime[key]) byTime[key] = { hh: it.fcstTime.slice(0, 2) + "시" };
      if (it.category === "TMP") byTime[key].tmp = parseFloat(it.fcstValue);
      if (it.category === "REH") byTime[key].reh = parseFloat(it.fcstValue);
      if (it.category === "WSD") byTime[key].wsd = parseFloat(it.fcstValue);
      if (it.category === "PCP") byTime[key].rain = parseKmaAmount(it.fcstValue);
      if (it.category === "SNO") byTime[key].snow = parseKmaAmount(it.fcstValue);
    });

    let maxRain = { val: 0, t: "" };
    let maxSnow = { val: 0, t: "" };
    let maxWind = { val: 0, t: "" };
    let maxFeels = { val: -99, t: "" };
    let minFeels = { val: 99, t: "" };

    Object.values(byTime).forEach(slot => {
      if (typeof slot.tmp === "number") {
        const feels = calcFeelsLike(slot.tmp, slot.reh ?? 50, slot.wsd ?? 0);
        if (typeof feels === "number") {
          if (feels > maxFeels.val) maxFeels = { val: feels, t: slot.hh };
          if (feels < minFeels.val) minFeels = { val: feels, t: slot.hh };
        }
      }
      if ((slot.rain || 0) > maxRain.val) maxRain = { val: slot.rain, t: slot.hh };
      if ((slot.snow || 0) > maxSnow.val) maxSnow = { val: slot.snow, t: slot.hh };
      if ((slot.wsd || 0) > maxWind.val) maxWind = { val: slot.wsd, t: slot.hh };
    });

    // 향후 6시간 예상 신적설 합계(cm) - 강수량(물 환산)과 별도로 눈 쌓임 예상치를 카드에 표시
    const sixKst = getKstDate(6 * 60 * 60 * 1000);
    const sixKey = `${sixKst.getUTCFullYear()}${String(sixKst.getUTCMonth() + 1).padStart(2, "0")}${String(sixKst.getUTCDate()).padStart(2, "0")}${String(sixKst.getUTCHours()).padStart(2, "0")}00`;
    const snow6h = Number(Object.keys(byTime)
      .filter(k => k <= sixKey)
      .reduce((sum, k) => sum + (byTime[k].snow || 0), 0)
      .toFixed(1));

    // 향후 24시간 시간별 예측 배열 생성 (그래프 연결용)
    const series = Object.keys(byTime).sort().map(key => {
      const slot = byTime[key];
      const t = `${key.slice(4, 6)}/${key.slice(6, 8)} ${key.slice(8, 10)}:00`;
      const temp = typeof slot.tmp === "number" ? slot.tmp : null;
      const feels = temp !== null ? calcFeelsLike(temp, slot.reh ?? 50, slot.wsd ?? 0) : null;
      return {
        t,
        temp,
        feels: typeof feels === "number" ? feels : null,
        rain: slot.rain || 0,
        wind: typeof slot.wsd === "number" ? slot.wsd : 0
      };
    });

    const alerts = [];
    let isDanger = false;
    if (maxRain.val >= 10)  { alerts.push(`${maxRain.t} 호우(${maxRain.val}mm)`); if (maxRain.val >= 30) isDanger = true; }
    if (maxSnow.val >= 1)   { alerts.push(`${maxSnow.t} 대설(${maxSnow.val}cm)`); if (maxSnow.val >= 3) isDanger = true; }
    if (maxWind.val >= 12)  { alerts.push(`${maxWind.t} 강풍(${maxWind.val}m/s)`); if (maxWind.val >= 14) isDanger = true; }
    if (maxFeels.val >= 33) { alerts.push(`${maxFeels.t} 폭염(체감 ${maxFeels.val}℃)`); if (maxFeels.val >= 35) isDanger = true; }
    if (minFeels.val <= -10){ alerts.push(`${minFeels.t} 한파(체감 ${minFeels.val}℃)`); if (minFeels.val <= -15) isDanger = true; }

    if (alerts.length > 0) {
      return {
        cls: isDanger ? "fc-danger" : "fc-warn",
        text: `기상청 24h 예보: ${alerts.slice(0, 2).join(" · ")} 예고`,
        series,
        snow6h
      };
    }
    if (minFeels.val === 99) return { cls: "fc-safe", text: "기상청 24h 예보: 특이 기상 없음", series, snow6h };
    return {
      cls: "fc-safe",
      text: `기상청 24h 예보: 특이 기상 없음 (체감 ${minFeels.val.toFixed(0)}℃ ~ ${maxFeels.val.toFixed(0)}℃)`,
      series,
      snow6h
    };
  } catch (e) {
    console.error("기상청 단기예보 API 오류:", e.message);
    return { cls: "fc-safe", text: "기상청 24h 예보: 일시 조회 지연" };
  }
}

async function fetchWeatherWarnings() {
  if (!WRN_API_KEY) return "";
  const url = `https://apis.data.go.kr/1360000/WthrWrnInfoService/getPwnStatus`
    + `?serviceKey=${svcKey(WRN_API_KEY)}&numOfRows=10&pageNo=1&dataType=JSON`;
  try {
    const res = await fetchWithRetry(url);
    const data = await res.json();
    return data.response?.body?.items?.item?.[0]?.t6 || "";
  } catch (e) {
    console.error("기상특보 API 오류:", e.message);
    return "";
  }
}

function splitOutsideParens(str) {
  const result = [];
  let current = "";
  let depth = 0;
  for (const ch of str) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      if (current.trim()) result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) result.push(current.trim());
  return result;
}

function parseSiteWarnings(wrnText, site) {
  if (!wrnText) return [];
  const matched = [];
  const lines = wrnText.split(/\r?\n/);

  lines.forEach(line => {
    if (!line.includes(":")) return;
    const colonIdx = line.indexOf(":");
    const titlePart = line.slice(0, colonIdx);
    const regionPart = line.slice(colonIdx + 1);
    const tokens = splitOutsideParens(regionPart);

    const isMatched = tokens.some(token => {
      if (site.wrnExclude && site.wrnExclude.some(ex => token.includes(ex))) return false;

      const openIdx = token.indexOf("(");
      const closeIdx = token.lastIndexOf(")");
      if (openIdx !== -1 && closeIdx > openIdx) {
        const parent = token.slice(0, openIdx).trim();
        const subs = token.slice(openIdx + 1, closeIdx).trim();
        if (site.wrnParent && parent.includes(site.wrnParent)) {
          return site.wrnSubKeys.some(sub => subs.includes(sub));
        }
        return site.wrnKeys.some(k => parent.includes(k) || subs.includes(k));
      }

      if (site.wrnParent && token.includes(site.wrnParent)) return true;
      return site.wrnKeys.some(k => token.includes(k));
    });

    if (isMatched) {
      const cleanTitle = titlePart.replace(/^[o○●\-\s]+/, "").trim();
      if (cleanTitle && !matched.includes(cleanTitle)) matched.push(cleanTitle);
    }
  });
  return matched;
}

// 같은 시도·측정소(당산·영등포 = 서울/영등포구)는 한 번만 호출해 함께 사용 (호출 수·실패 기회 절감)
async function fetchAirQuality(sido, station) {
  const r = await cachedCall(`air_${sido}_${station}`, () => fetchAirQualityRaw(sido, station));
  return { ...r }; // 사업장별로 직전값 유지 등 후처리를 하므로 복사본 반환
}

function toAirResult(target, station, fallbackStation) {
  return {
    pm10: isNaN(Number(target.pm10Value)) ? "-" : Number(target.pm10Value),
    pm25: isNaN(Number(target.pm25Value)) ? "-" : Number(target.pm25Value),
    o3: (target.o3Value === "-" || target.o3Value === undefined || isNaN(Number(target.o3Value))) ? "-" : Number(target.o3Value),
    stationName: target.stationName || station,
    fallbackStation
  };
}

// 1순위: 측정소 1곳만 조회(getMsrstnAcctoRltmMesureDnsty) → 응답이 작아 빠르고 시간 초과가 적음
// 2순위: 측정소 점검('-')·조회 실패 시 시·도 전체 조회(getCtprvnRltmMesureDnsty)로 대체 측정소 사용
async function fetchAirQualityRaw(sido, station) {
  if (!AIR_API_KEY) return { pm10: "-", pm25: "-", o3: "-", fallbackStation: null };
  const base = "https://apis.data.go.kr/B552584/ArpltnInforInqireSvc";

  let stationErr = null;
  try {
    const url = `${base}/getMsrstnAcctoRltmMesureDnsty?serviceKey=${svcKey(AIR_API_KEY)}`
      + `&returnType=json&numOfRows=1&pageNo=1&stationName=${encodeURIComponent(station)}&dataTerm=DAILY&ver=1.0`;
    const res = await fetchWithRetry(url, {}, 2);
    const data = await res.json();
    const items = data.response?.body?.items || [];
    const target = Array.isArray(items) ? items[0] : null;
    if (target && target.pm10Value && target.pm10Value !== "-") {
      return toAirResult({ ...target, stationName: station }, station, null);
    }
    stationErr = "측정값 없음(점검 중)";
  } catch (e) {
    stationErr = e.message;
  }

  try {
    const url = `${base}/getCtprvnRltmMesureDnsty?serviceKey=${svcKey(AIR_API_KEY)}`
      + `&returnType=json&numOfRows=50&pageNo=1&sidoName=${encodeURIComponent(sido)}&ver=1.0`;
    const res = await fetchWithRetry(url, {}, 2);
    const data = await res.json();
    const items = data.response?.body?.items || [];
    let target = items.find(i => String(i.stationName || "").includes(station) && i.pm10Value !== "-");
    let fallbackStation = null;
    if (!target) {
      target = items.find(i => i.pm10Value && i.pm10Value !== "-");
      if (target) fallbackStation = target.stationName;
    }
    if (!target) throw new Error("시·도 조회에도 유효 측정값 없음");
    console.log(`[에어코리아] ${station} 측정소 조회 실패(${stationErr}) → ${sido} 전체 조회로 대체${fallbackStation ? ` (대체 측정소 ${fallbackStation})` : ""}`);
    return toAirResult(target, station, fallbackStation);
  } catch (e) {
    console.error(`에어코리아 API 오류(${sido}·${station}): 측정소 조회 ${stationErr} / 시·도 조회 ${e.message}`);
    return { pm10: "-", pm25: "-", o3: "-", fallbackStation: null };
  }
}

// 같은 지역코드(당산·영등포 = 영등포구)는 한 번만 호출
async function fetchLivingIndex(areaNo) {
  const r = await cachedCall(`uv_${areaNo}`, () => fetchLivingIndexRaw(areaNo));
  return { ...r };
}

async function fetchLivingIndexRaw(areaNo) {
  if (!LIVING_API_KEY) return { uv: "-" };
  const tryDates = [
    getKstDate(),
    getKstDate(-3 * 60 * 60 * 1000),
    getKstDate(-6 * 60 * 60 * 1000)
  ];

  for (const d of tryDates) {
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(d.getUTCDate()).padStart(2, "0");
    const hh = String(Math.floor(d.getUTCHours() / 3) * 3).padStart(2, "0");
    const timeStr = `${yyyy}${mm}${dd}${hh}`;

    const uvUrl = `https://apis.data.go.kr/1360000/LivingWthrIdxServiceV5/getUVIdxV5`
      + `?serviceKey=${svcKey(LIVING_API_KEY)}&areaNo=${areaNo}&time=${timeStr}&dataType=JSON&numOfRows=10&pageNo=1`;

    try {
      const res = await fetchWithRetry(uvUrl);
      const data = await res.json();
      const item = data.response?.body?.items?.item?.[0];

      if (item) {
        const val = [item.h0, item.h3, item.h6].find(v => v !== "" && v !== undefined && v !== null);
        if (val !== undefined) return { uv: Number(val) };
      } else {
        console.log(`자외선 응답 없음(${areaNo}, ${timeStr}) [HTTP ${res.status}]:`, JSON.stringify(data).slice(0, 150));
      }
    } catch (e) {
      console.error(`자외선 API 오류(${areaNo}, ${timeStr}):`, e.message);
    }
  }
  return { uv: "-" };
}

// 4단계 공식 재난 위기경보 판정 (생활·보건 지수는 경계/심각·푸시 대상에서 완전 분리)
function evaluateRisk(w, air, living, warnings) {
  const severeWrns = warnings.filter(t => t.includes("경보"));
  const hasAdvisoryWrn = warnings.some(t => t.includes("주의보"));

  // [공식 위기경보 4단계: 심각 (Red) - 푸시·메일 발송]
  if (severeWrns.length >= 2) {
    return { level: "심각", color: "#ef4444", badge: "bg-red", action: `복합 기상경보(${severeWrns.join(", ")}) 발효 - 비상근무 강화 및 옥외활동 전면 중지`, checklist: CHECKLIST_URLS.EMERGENCY };
  }
  if (w.rain >= 50 || w.wind >= 21) {
    return { level: "심각", color: "#ef4444", badge: "bg-red", action: "극한 호우/강풍 발생 - 옥외작업 전면 중지 및 긴급 비상대응 실시", checklist: CHECKLIST_URLS.EMERGENCY };
  }
  if (typeof w.feelsLike === "number" && w.feelsLike >= 38) {
    return { level: "심각", color: "#ef4444", badge: "bg-red", action: `극한 폭염(체감 ${w.feelsLike}℃) - 옥외작업 전면 중지 및 온열질환 비상대응`, checklist: CHECKLIST_URLS.HEAT };
  }
  if (typeof w.feelsLike === "number" && w.feelsLike <= -20) {
    return { level: "심각", color: "#ef4444", badge: "bg-red", action: `극한 한파(체감 ${w.feelsLike}℃) - 옥외작업 중지 및 시설 동파 긴급점검`, checklist: CHECKLIST_URLS.COLD };
  }

  // [공식 위기경보 3단계: 경계 (Orange) - 푸시·메일 발송]
  if (severeWrns.length === 1) {
    return { level: "경계", color: "#f97316", badge: "bg-orange", action: `공식 기상경보(${severeWrns.join(", ")}) 발효 - 비상대응 매뉴얼 가동`, checklist: CHECKLIST_URLS.EMERGENCY };
  }
  if (w.rain >= 30 || w.wind >= 14) {
    return { level: "경계", color: "#f97316", badge: "bg-orange", action: "호우/강풍 경계 - 배수로·차수판 및 옥외시설 긴급점검", checklist: CHECKLIST_URLS.RAIN_WIND };
  }
  if (typeof w.feelsLike === "number" && w.feelsLike >= 35) {
    return { level: "경계", color: "#f97316", badge: "bg-orange", action: `폭염 경계(체감 ${w.feelsLike}℃) - 무더위 시간대 옥외작업 단축 및 온열질환 예방`, checklist: CHECKLIST_URLS.HEAT };
  }
  if (typeof w.feelsLike === "number" && w.feelsLike <= -15) {
    return { level: "경계", color: "#f97316", badge: "bg-orange", action: `한파 경계(체감 ${w.feelsLike}℃) - 옥외작업 단축 및 배관 동파·결빙 긴급점검`, checklist: CHECKLIST_URLS.COLD };
  }

  // [공식 위기경보 2단계: 주의 (Yellow) - 이력 기록·푸시 미발송]
  if (hasAdvisoryWrn) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: `기상주의보(${warnings.join(", ")}) 발효 - 사전 예방점검 실시`, checklist: CHECKLIST_URLS.RAIN_WIND };
  }
  if (typeof w.feelsLike === "number" && w.feelsLike >= 33) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: `체감온도 ${w.feelsLike}℃(폭염) - 조리실·현장 휴게시간 부여`, checklist: CHECKLIST_URLS.HEAT };
  }
  if (typeof w.feelsLike === "number" && w.feelsLike <= -10) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: `체감온도 ${w.feelsLike}℃(한파) - 동파 및 출입구 결빙 점검`, checklist: CHECKLIST_URLS.COLD };
  }

  // [생활·보건 관제 안내: 미세먼지·오존·자외선은 최대 '주의'까지만 반영하여 오경보 푸시 방지]
  if ((typeof air.pm10 === "number" && air.pm10 >= 151) || (typeof air.pm25 === "number" && air.pm25 >= 76)) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: `[보건관제] ${dustLabel(air, 151, 76)} 매우나쁨 - 옥외작업 단축 및 방진마스크 지급`, checklist: CHECKLIST_URLS.DUST };
  }
  if (typeof air.o3 === "number" && air.o3 >= 0.12) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: `[보건관제] 오존 주의보 수준(${air.o3}ppm) - 시설·미화 옥외작업 단축 및 실내 대피 권고`, checklist: CHECKLIST_URLS.DUST };
  }
  if (typeof air.o3 === "number" && air.o3 >= 0.091) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: `[보건관제] 오존 나쁨(${air.o3}ppm) - 시설·미화 옥외작업자 휴식 권고`, checklist: CHECKLIST_URLS.DUST };
  }
  if (typeof living.uv === "number" && living.uv >= 8) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: "[보건관제] 자외선 매우높음 - 시설·미화 옥외작업자 차광·휴식 조치", checklist: CHECKLIST_URLS.UV };
  }
  if ((typeof air.pm10 === "number" && air.pm10 >= 81) || (typeof air.pm25 === "number" && air.pm25 >= 36)) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: `[보건관제] ${dustLabel(air, 81, 36)} 나쁨 - 시설·미화 옥외작업자 마스크 착용 권고`, checklist: CHECKLIST_URLS.DUST };
  }

  // [데이터 수집 실패 처리: 기상청 API 장애 시 정상 오표시 방지]
  if (w.dataOk === false) {
    return { level: "수집실패", color: "#64748b", badge: "bg-stale", action: "기상청 데이터 수집 실패 - 일시적 통신 장애 (공식 기상포털 확인 필요)", checklist: "" };
  }

  // [1단계: 관심 (Blue)]
  return { level: "관심", color: "#3b82f6", badge: "bg-blue", action: "특이사항 없음 (상시 모니터링 및 정상 근무)", checklist: "" };
}

// 공개 저장소 보안: 세부 설비 용량·전산실 층수 등 민감 사양 제외
const SITE_PROFILES = {
  "당산(본사)": "업무시설(본사), 핵심 전산·통신시설 보호 최우선, 대피장소: 당산서중학교, 방재실: 02-2610-6320",
  "영등포": "업무·의료 복합시설(병원·의원 다수 입주→환자 대피 최우선), 대피장소: 타임스퀘어 입구, 방재실: 02-2610-6370",
  "부산지사": "다수 입주사 업무시설(층별 대피유도·수방벽 구축 중점), 대피장소: 중구 MG새마을금고(도보 2분), 방재실: 051-464-9300",
  "대구지사": "업무시설(심층 지하 침수·제연 주의 및 장애인 대피지원 중점), 대피장소: 남대구우체국 정문 공터, 방재실: 053-474-3452",
  "광주지사": "고층 업무시설(외벽 유리 강풍·태풍 파손 주의), 대피장소: 평화공원, 방재실: 062-375-2607"
};

// 3단계(경계)·4단계(심각) 진입 시 Gemini AI 실전 도상훈련 시나리오 자동 생성
async function generateAiScenario(siteName, risk, w, air, living, warnings, updatedAt) {
  if (!GEMINI_API_KEY) {
    console.log("GEMINI_API_KEY 미설정으로 AI 시나리오 생성을 건너뜁니다.");
    return null;
  }

  const wrnStr = warnings.length > 0 ? warnings.join(", ") : "발효 특보 없음";
  const prompt = `당신은 공공기관(우체국금융개발원) 안전보건관리팀의 재난대응 훈련 총괄 전문가입니다.
현재 아래 사업장에 재난 위기경보 [${risk.level}] 단계가 발령되었습니다.
아래 실제 관제 데이터와 사업장 정보를 바탕으로, 현장에서 직원들이 대본을 읽으며 즉시 실시할 수 있는 [기본 개요 + 실전 도상훈련 진행 대본]을 한국어로 작성해 주세요.

[현재 관제 현황]
- 사업장: 우체국금융개발원 ${siteName}
- 사업장 시설·대피 정보: ${SITE_PROFILES[siteName] || "일반 업무시설"}
- 위기경보 단계: ${risk.level} (${risk.action})
- 발효 기상특보: ${wrnStr}
- 기상 수치: 기온 ${w.temp}℃ (체감 ${w.feelsLike}℃), 습도 ${w.reh}%, 강수량 ${w.rain}mm/h, 풍속 ${w.wind}m/s / 대기·보건: PM10 ${air.pm10}, PM2.5 ${air.pm25}, 오존 ${air.o3}ppm, 자외선 ${living.uv}

[작성 원칙 - 반드시 지킬 것]
1. 사업장 특성(시설 유형, 중점 관리사항)을 상황 부여·돌발 변수·대피 판단에 직접 반영할 것. 다른 사업장에도 그대로 쓸 수 있는 일반론은 피할 것.
2. 위에 주어지지 않은 정보(층수, 설비 위치·명칭, 사람 이름, 전화번호, 인원수)는 절대 지어내지 말 것. 필요하면 [해당 층], [담당자명], [연락처]처럼 대괄호 빈칸으로 남길 것. 대피장소·방재실 연락처는 위에 주어진 것만 사용할 것.
3. 위기경보 단계(${risk.level})에 맞는 수위로 작성할 것. 경계는 사전 예방·대비 중심, 심각은 작업 중지·대피·비상근무 중심.
4. 분량은 전체 약 3,000자 이내로 간결하게 쓰되, 아래 PART 1과 PART 2의 4단계를 빠짐없이 끝까지 작성할 것.

[작성 형식 - 아래 두 파트를 반드시 순서대로 포함]

■ PART 1. 도상훈련 기본 개요
1. 훈련 개요: 훈련명, 대상 사업장, 위기경보 단계, 가정 상황 요약(2줄)
2. 시간대별 핵심 초동조치 요약: T+0분 / T+10분 / T+20분 / T+30분 핵심 조치
3. 역할별 임무 카드: 통제관(안전보건담당자) / 시설·방재실(협력업체) / 부서별 대피유도요원 / 전 직원

■ PART 2. 실전 도상훈련 진행 시나리오 (단계별 상황 부여 및 대응 대본)
※ 통제관의 [상황 메시지 부여]와 각 담당자의 [보고·지시·조치 대사] 형식으로, 대사는 큰따옴표(" ")를 쓴 자연스러운 구어체로 작성할 것.
- [1단계: 상황 접수 및 전파 (T+0분)] 통제관 상황 부여 / 시설·방재실 보고 / 안전보건담당자 전파·초동 지시
- [2단계: 초동대응 및 현장 통제 (T+10분)] 시설·방재실 방호조치 보고 / 대피유도요원 직원 안내·점검
- [3단계: 돌발 복합위기 발생 및 비상대응 (T+20분)] 재난 유형과 사업장 특성에 맞는 현실적인 돌발 변수 1건 부여 / 긴급 보고 및 119 신고·응급대응 / 비상대피 또는 작업중지 명령 및 경영진 보고
- [4단계: 상황 수습 및 강평 (T+30분)] 피해 현황·인원 점검 결과 보고 / 통제관 훈련 종료 선언 및 핵심 토의 과제 3가지

※ 인사말이나 마크다운 기호(#, **)를 쓰지 말고, 공문서·훈련 시나리오집 스타일의 깔끔한 텍스트로 작성할 것.
※ 마지막 줄에 반드시 "— 훈련 종료 —"를 적을 것.`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  // 응답이 여러 조각으로 나뉘거나(사고 과정 조각 포함) 길이 제한으로 끊기는 경우를 모두 처리
  const extract = (data) => {
    const cand = data?.candidates?.[0];
    const parts = cand?.content?.parts || [];
    return {
      text: parts.filter(p => p && typeof p.text === "string" && !p.thought).map(p => p.text).join(""),
      finish: cand?.finishReason || ""
    };
  };

  try {
    let contents = [{ role: "user", parts: [{ text: prompt }] }];
    let full = "";
    let lastFinish = "";
    for (let round = 0; round < 3; round++) {
      const res = await fetchWithRetry(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents, generationConfig: { temperature: 0.4, maxOutputTokens: 8192 } })
      });
      const data = await res.json();
      const { text, finish } = extract(data);
      lastFinish = finish;
      if (!text) {
        if (!full) console.error(`AI 시나리오 응답 오류(${siteName}):`, JSON.stringify(data).slice(0, 200));
        break;
      }
      full += text;
      const looksDone = /훈련 종료\s*—?\s*$/.test(full.trim());
      if (finish !== "MAX_TOKENS" && (looksDone || round > 0 || full.length > 1500)) break;
      console.log(`AI 시나리오 이어쓰기(${siteName}) · 종료사유 ${finish || "없음"} · 현재 ${full.length}자`);
      contents = contents.concat([
        { role: "model", parts: [{ text }] },
        { role: "user", parts: [{ text: "끊긴 부분 바로 다음 글자부터 이어서 끝까지 작성하세요. 앞 내용을 반복하지 마세요." }] }
      ]);
    }
    if (!full) return null;
    const complete = /훈련 종료/.test(full.slice(-200));
    console.log(`AI 도상훈련 시나리오 생성 완료: ${siteName} (${risk.level}) · ${full.length}자${complete ? "" : ` · ⚠ 끝부분 잘림 의심(종료사유 ${lastFinish})`}`);
    return { generatedAt: updatedAt, level: risk.level, content: full.trim(), complete };
  } catch (e) {
    console.error(`AI 시나리오 API 오류(${siteName}):`, e.message);
    return null;
  }
}

// 사업장별 경계·심각 격상 시 자동 메일 발송 (사업장 메일 공란 시 공통참조로 단독 발송)
const ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 동일 사업장·동일 등급 이상 재발송 방지 쿨다운 (6시간)

// 수집실패 시 직전 정상 판정 단계를 이어받아 중복 경보/통계 부풀림 방지
function getEffectivePrevLevel(prevSite) {
  if (!prevSite) return "관심";
  if (prevSite.lastValidLevel && prevSite.lastValidLevel !== "수집실패") return prevSite.lastValidLevel;
  const lvl = prevSite.risk?.level;
  return (lvl && lvl !== "수집실패") ? lvl : "관심";
}

function isInCooldown(cooldowns, siteName, currRank, nowMs) {
  const rec = cooldowns?.[siteName];
  if (!rec || !rec.sentAt) return false;
  return (nowMs - rec.sentAt < ALERT_COOLDOWN_MS) && (rec.rank >= currRank);
}

async function sendAlertEmails(newResults, prevResults = [], cooldowns = {}) {
  const user = process.env.MAIL_USER;
  const pass = process.env.MAIL_PASS;
  const rawEmails = process.env.SITE_EMAILS;

  if (!user || !pass || !rawEmails) {
    console.log("메일 설정(MAIL_USER/MAIL_PASS/SITE_EMAILS) 미등록 - 발송 생략");
    return;
  }

  let emailMap = {};
  try {
    emailMap = JSON.parse(rawEmails);
  } catch (e) {
    console.error("SITE_EMAILS JSON 파싱 오류:", e.message);
    return;
  }

  const parseList = (str) =>
    String(str || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  const commonList = parseList(emailMap["공통참조"]);
  const levelRank = { 정상: 1, 관심: 1, 주의: 2, 경계: 3, 심각: 4 };

  const prevRankMap = {};
  (prevResults || []).forEach((item) => {
    const effLvl = getEffectivePrevLevel(item);
    prevRankMap[item.name] = levelRank[effLvl] || 1;
  });

  const nowMs = Date.now();
  // 경계(3) 이상이면서 직전보다 단계가 올라가고, 6시간 쿨다운이 아닌 사업장만 발송
  const targets = newResults.filter((r) => {
    const currRank = levelRank[r.risk?.level] || 1;
    const prevRank = prevRankMap[r.name] || 1;
    if (!(currRank >= 3 && currRank > prevRank)) return false;
    if (isInCooldown(cooldowns, r.name, currRank, nowMs)) {
      console.log(`[${r.name}] 메일 발송 생략 (6시간 쿨다운 적용 중)`);
      return false;
    }
    return true;
  });

  if (targets.length === 0) return;

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user, pass }
  });

  for (const r of targets) {
    const siteList = parseList(emailMap[r.name]);
    if (siteList.length === 0 && commonList.length === 0) {
      console.log(`[${r.name}] 수신자 없음 - 메일 발송 생략`);
      continue;
    }

    // 사업장 담당자가 비어있으면 공통참조(본인)를 받는사람(to)으로 발송
    const to = siteList.length > 0 ? siteList.join(", ") : commonList.join(", ");
    const ccList = siteList.length > 0 ? commonList.filter((e) => !siteList.includes(e)) : [];
    const cc = ccList.length > 0 ? ccList.join(", ") : undefined;

    const wrnText = r.warnings?.length > 0 ? r.warnings.join(", ") : "없음";
    const checklistUrl = r.risk?.checklist || FORM_URL;
    const dashboardUrl = "https://shs0128.github.io/posid-diaster-monitoring-system/";
    const badgeColor = r.risk.level === "심각" ? "#dc2626" : "#ea580c";

    const html = `
      <div style="font-family:'Malgun Gothic',sans-serif; max-width:600px; border:1px solid #e2e8f0; border-radius:12px; overflow:hidden;">
        <div style="background:${badgeColor}; color:#ffffff; padding:16px 20px;">
          <h2 style="margin:0; font-size:18px;">[PoSID 자연재난 경보] ${r.name} '${r.risk.level}' 단계 발효</h2>
        </div>
        <div style="padding:20px; color:#0f172a; line-height:1.6; font-size:14px;">
          <p style="margin-top:0;"><strong>우체국금융개발원 ${r.name}</strong>에 위기경보 <strong style="color:${badgeColor};">${r.risk.level}</strong> 단계가 감지되었습니다.</p>
          <table style="width:100%; border-collapse:collapse; margin:14px 0; font-size:13.5px;">
            <tr><td style="padding:8px; border:1px solid #e2e8f0; background:#f8fafc; width:110px;"><strong>발효 특보</strong></td><td style="padding:8px; border:1px solid #e2e8f0;">${wrnText}</td></tr>
            <tr><td style="padding:8px; border:1px solid #e2e8f0; background:#f8fafc;"><strong>기상 현황</strong></td><td style="padding:8px; border:1px solid #e2e8f0;">기온 ${r.weather?.temp}℃ (체감 ${r.weather?.feelsLike}℃) · 강수 ${r.weather?.rain}mm/h · 풍속 ${r.weather?.wind}m/s</td></tr>
            <tr><td style="padding:8px; border:1px solid #e2e8f0; background:#f8fafc;"><strong>대기·보건</strong></td><td style="padding:8px; border:1px solid #e2e8f0;">미세먼지 ${r.air?.pm10} · 초미세 ${r.air?.pm25} · 오존 ${r.air?.o3 ?? "-"}ppm · 자외선 ${r.living?.uv}</td></tr>
            <tr><td style="padding:8px; border:1px solid #e2e8f0; background:#f8fafc;"><strong>조치 권고</strong></td><td style="padding:8px; border:1px solid #e2e8f0;"><strong>${r.risk?.action}</strong></td></tr>
          </table>
          <div style="margin-top:18px;">
            <a href="${checklistUrl}" style="display:inline-block; background:#2563eb; color:#ffffff; text-decoration:none; padding:10px 16px; border-radius:8px; font-weight:700; margin-right:8px;">사전점검표 작성 ↗</a>
            <a href="${dashboardUrl}" style="display:inline-block; background:#0f172a; color:#ffffff; text-decoration:none; padding:10px 16px; border-radius:8px; font-weight:700;">실시간 관제 대시보드 ↗</a>
          </div>
        </div>
      </div>
    `;

    try {
      await transporter.sendMail({
        from: `"[PoSID] 자연재난 실시간 관제" <${user}>`,
        to,
        cc,
        subject: `[PoSID 재난경보] ${r.name} '${r.risk.level}' 단계 발효 안내`,
        html
      });
      console.log(`[${r.name}] 경보 메일 발송 완료 (to: ${to})`);
    } catch (err) {
      console.error(`[${r.name}] 메일 발송 실패:`, err.message);
    }
  }
}


// 경계·심각 격상 시 백그라운드 웹 푸시 일괄 발송 (Cloudflare KV 구독자 대상)
async function sendWebPushAlerts(newResults, prevResults = [], cooldowns = {}, releasedTargets = []) {
  if (!webpush || !VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !PUSH_ADMIN_KEY) {
    console.log("웹 푸시 설정 미등록(web-push/VAPID/PUSH_ADMIN_KEY) - 푸시 발송 생략");
    return;
  }

  const levelRank = { 정상: 1, 관심: 1, 주의: 2, 경계: 3, 심각: 4 };
  const prevRankMap = {};
  (prevResults || []).forEach((item) => {
    const effLvl = getEffectivePrevLevel(item);
    prevRankMap[item.name] = levelRank[effLvl] || 1;
  });

  const nowMs = Date.now();
  const targets = newResults.filter((r) => {
    const currRank = levelRank[r.risk?.level] || 1;
    const prevRank = prevRankMap[r.name] || 1;
    if (!(currRank >= 3 && currRank > prevRank)) return false;
    if (isInCooldown(cooldowns, r.name, currRank, nowMs)) {
      console.log(`[${r.name}] 웹 푸시 생략 (6시간 쿨다운 적용 중)`);
      return false;
    }
    return true;
  });

  if (targets.length === 0 && releasedTargets.length === 0) return;

  try {
    webpush.setVapidDetails("mailto:shs87567850@gmail.com", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    const listRes = await fetchWithRetry(`${PUSH_SERVER_URL}/list`, {
      headers: { Authorization: `Bearer ${PUSH_ADMIN_KEY}` }
    });
    const subs = await listRes.json();
    if (!Array.isArray(subs) || subs.length === 0) {
      console.log("등록된 푸시 구독 기기 없음");
      return;
    }

    for (const r of targets) {
      const payload = JSON.stringify({
        title: `[PoSID 재난경보] ${r.name} '${r.risk.level}' 단계`,
        body: `${r.risk.action}`,
        url: "https://shs0128.github.io/posid-diaster-monitoring-system/"
      });

      for (const sub of subs) {
        try {
          await webpush.sendNotification(sub, payload);
        } catch (err) {
          if (err.statusCode === 404 || err.statusCode === 410) {
            // 만료된 기기 자동 삭제
            await fetch(`${PUSH_SERVER_URL}/delete`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${PUSH_ADMIN_KEY}`
              },
              body: JSON.stringify({ endpoint: sub.endpoint })
            }).catch(() => {});
          }
        }
      }
      console.log(`[${r.name}] 웹 푸시 발송 완료 (대상 ${subs.length}대)`);
    }

    // 경보 해제 푸시 발송 ('관심' 2회 연속 유지 시에만 상황 종료 통보)
    for (const item of releasedTargets) {
      const r = item.site;
      const payload = JSON.stringify({
        title: `[PoSID 재난경보 해제] ${r.name} 상황 종료`,
        body: `2회 연속 '관심' 단계가 유지되어 직전 '${item.prevHighLevel}' 경보가 해제되었습니다. 정상 관제 중입니다.`,
        url: "https://shs0128.github.io/posid-diaster-monitoring-system/"
      });

      for (const sub of subs) {
        try {
          await webpush.sendNotification(sub, payload);
        } catch (err) {
          if (err.statusCode === 404 || err.statusCode === 410) {
            await fetch(`${PUSH_SERVER_URL}/delete`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${PUSH_ADMIN_KEY}` },
              body: JSON.stringify({ endpoint: sub.endpoint })
            }).catch(() => {});
          }
        }
      }
      console.log(`[${r.name}] 경보 해제 푸시 발송 완료 (대상 ${subs.length}대)`);
    }
  } catch (e) {
    console.error("웹 푸시 발송 오류:", e.message);
  }
}

// ===== 푸시 알림 테스트 (Actions에서 '푸시 테스트'를 체크하고 수동 실행할 때만) =====
// 데이터 수집·저장은 하지 않고, 등록된 모든 기기에 시험 알림 1건만 보냄
async function runPushTest() {
  console.log("[푸시 테스트] 시험 알림 발송을 시작합니다 (데이터 수집은 하지 않음)");
  if (!webpush || !VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !PUSH_ADMIN_KEY) {
    console.log("[푸시 테스트] 실패: VAPID 키 또는 PUSH_ADMIN_KEY가 설정되지 않았습니다");
    process.exitCode = 1;
    return;
  }
  webpush.setVapidDetails("mailto:shs87567850@gmail.com", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  const listRes = await fetch(`${PUSH_SERVER_URL}/list`, { headers: { Authorization: `Bearer ${PUSH_ADMIN_KEY}` }, signal: AbortSignal.timeout(15000) });
  const subs = await listRes.json();
  if (!Array.isArray(subs) || subs.length === 0) {
    console.log("[푸시 테스트] 등록된 기기가 없습니다. 휴대폰 앱에서 '푸시 알림 받기'를 먼저 눌러 주세요.");
    return;
  }
  const kst = getKstDate();
  const hhmm = `${String(kst.getUTCHours()).padStart(2, "0")}:${String(kst.getUTCMinutes()).padStart(2, "0")}`;
  const payload = JSON.stringify({
    title: "[PoSID 재난관제] 푸시 알림 테스트",
    body: `${hhmm} 시험 발송입니다. 이 알림이 보이면 경보 알림을 정상적으로 받을 수 있습니다.`,
    url: "https://shs0128.github.io/posid-diaster-monitoring-system/"
  });
  let ok = 0, expired = 0, failed = 0;
  for (const sub of subs) {
    const host = (() => { try { return new URL(sub.endpoint).host; } catch { return "알 수 없음"; } })();
    try {
      await webpush.sendNotification(sub, payload);
      ok++;
      console.log(`  ✓ 발송 성공 (${host})`);
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        expired++;
        console.log(`  - 만료된 구독 삭제 (${host})`);
        await fetch(`${PUSH_SERVER_URL}/delete`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${PUSH_ADMIN_KEY}` },
          body: JSON.stringify({ endpoint: sub.endpoint })
        }).catch(() => {});
      } else {
        failed++;
        console.log(`  ✗ 발송 실패 (${host}): ${err.statusCode || ""} ${err.message}`);
      }
    }
  }
  console.log(`[푸시 테스트] 등록 ${subs.length}대 · 성공 ${ok} · 만료 정리 ${expired} · 실패 ${failed}`);
}

async function main() {
  if (process.env.TEST_PUSH === "true") {
    await runPushTest();
    return;
  }
  const kst = getKstDate();
  const updatedAt = `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, "0")}-${String(kst.getUTCDate()).padStart(2, "0")} ${String(kst.getUTCHours()).padStart(2, "0")}:${String(kst.getUTCMinutes()).padStart(2, "0")} (KST)`;

  let prevData = { results: [] };
  if (fs.existsSync("data.json")) {
    try { prevData = JSON.parse(fs.readFileSync("data.json", "utf8")); } catch {}
  }

  let logs = [];
  if (fs.existsSync("logs.json")) {
    try { logs = JSON.parse(fs.readFileSync("logs.json", "utf8")); } catch {}
  }

  // 공공데이터포털 사전 점검 (전면 장애 시 직전 값 유지·수집실패 로직으로 빠르게 넘어감)
  const dataGoOk = await probeDataGo();
  if (!dataGoOk) {
    DATA_GO_DOWN = true;
    console.error("[사전 점검] 공공데이터포털 전면 접속 장애 → 이번 회차는 공공 API 호출을 생략하고 직전 값 유지 로직 적용");
  }

  // 기상특보 + 지진정보 + 태풍정보 병렬 조회
  const [wrnText, earthquake, typhoon, snowObsBySite, awsMinute] = await Promise.all([
    fetchWeatherWarnings(),
    fetchLatestEarthquake(),
    fetchActiveTyphoon(),
    fetchSnowObsBySite().catch(e => { console.error("[적설관측] 오류:", e.message); return {}; }),
    fetchAwsMinute().catch(e => { console.error("[AWS 관측] 오류:", e.message); return null; })
  ]);
  if (awsMinute) {
    const summary = SITES.map(s => {
      const a = pickAwsForSite(awsMinute, s.name);
      return a ? `${s.name} ${a.stn}번 ${a.ta}℃·${a.ws ?? "-"}m/s·${a.rn60 ?? "-"}mm` : `${s.name} 없음`;
    }).join(" / ");
    console.log(`[AWS 관측] ${awsMinute.tm} 기준 · ${summary}`);
  } else {
    console.log("[AWS 관측] 매분 관측 미수신 → 초단기실황(정시) 값 사용");
  }

  const results = [];
  const levelPriority = { "정상": 1, "관심": 1, "주의": 2, "경계": 3, "심각": 4 };

  for (const site of SITES) {
    const [rawW, air, living, forecast] = await Promise.all([
      fetchKmaWeather(site.nx, site.ny),
      fetchAirQuality(site.sido, site.station),
      fetchLivingIndex(site.areaNo),
      fetchKmaForecast(site.nx, site.ny)
    ]);

    // [대체 2단계] 실황·초단기예보 모두 실패한 경우: 1회차는 직전 값 유지, 2회 연속 실패 시에만 '수집실패' 표시
    const prevSiteForWx = (prevData.results || []).find(p => p.name === site.name);
    const awsSite = pickAwsForSite(awsMinute, site.name);
    const mergedW = mergeAwsWeather(rawW, awsSite);
    let w = { ...mergedW, observedAt: mergedW.dataOk ? updatedAt : null };
    let kmaFailStreak = 0;
    if (!w.dataOk) {
      kmaFailStreak = (prevSiteForWx?.kmaFailStreak || 0) + 1;
      const prevW = prevSiteForWx?.weather;
      const prevUsable = prevW && typeof prevW.temp === "number" && prevW.dataOk !== false;
      if (kmaFailStreak < KMA_FAIL_THRESHOLD && prevUsable) {
        w = {
          ...prevW,
          dataOk: true,
          source: "prev",
          observedAt: prevW.observedAt || prevData.updatedAt || null
        };
        console.log(`[${site.name}] 기상청 수집 실패 ${kmaFailStreak}회차 → 직전 값 유지 (${w.observedAt} 기준)`);
      } else {
        console.error(`[${site.name}] 기상청 수집 ${kmaFailStreak}회 연속 실패 → '수집실패' 표시`);
      }
    }

    // [대기질 대체] 에어코리아 조회 실패 시 1회차는 직전 값 유지, 2회 연속 실패면 '-' 표시
    let airFailStreak = 0;
    const airFailed = typeof air.pm10 !== "number" && typeof air.pm25 !== "number" && typeof air.o3 !== "number";
    if (airFailed) {
      airFailStreak = (prevSiteForWx?.airFailStreak || 0) + 1;
      const prevAir = prevSiteForWx?.air;
      const prevAirOk = prevAir && (typeof prevAir.pm10 === "number" || typeof prevAir.o3 === "number") && !prevAir.heldFrom;
      if (airFailStreak < KMA_FAIL_THRESHOLD && prevAirOk) {
        Object.assign(air, { pm10: prevAir.pm10, pm25: prevAir.pm25, o3: prevAir.o3, stationName: prevAir.stationName, heldFrom: prevData.updatedAt || null });
        console.log(`[${site.name}] 에어코리아 수집 실패 ${airFailStreak}회차 → 직전 값 유지`);
      }
    }

    const warnings = parseSiteWarnings(wrnText, site);
    let risk = evaluateRisk(w, air, living, warnings);

    // 지진 계기진도(MMI) 기반 위기경보 일원화 판정 (카드·배너·이메일·웹푸시·지도 공통 적용)
    let eqStatus = null;
    if (earthquake && SITE_LATLNG[site.name]) {
      const [sLat, sLon] = SITE_LATLNG[site.name];
      const distKm = haversineKm(earthquake.lat, earthquake.lon, sLat, sLon);
      const judged = evaluateEqRiskForSite(earthquake, site, distKm);

      eqStatus = {
        distKm,
        mmi: judged.mmi,
        mmiLabel: judged.mmiLabel,
        level: judged.level,
        color: judged.color
      };

      if (judged.action) {
        const tag = judged.mmi ? `지진(${judged.mmiLabel} · 규모 ${earthquake.mag})` : `지진(규모 ${earthquake.mag} · ${distKm}km)`;
        warnings.unshift(tag);
        if (levelPriority[judged.level] > (levelPriority[risk.level] || 1)) {
          risk = {
            ...risk,
            level: judged.level,
            color: judged.color,
            badge: judged.badge,
            action: judged.action,
            checklist: CHECKLIST_URLS.EMERGENCY
          };
        }
      }
    }

    const prevSite = (prevData.results || []).find(p => p.name === site.name);
    const prevValidLevel = getEffectivePrevLevel(prevSite);
    const prevValidScenario = prevSite?.scenario?.content ? prevSite.scenario : (prevSite?.lastValidScenario || null);
    let scenario = null;

    if (risk.level === "경계" || risk.level === "심각") {
      if (prevValidLevel === risk.level && prevValidScenario?.content) {
        scenario = prevValidScenario;
      } else {
        scenario = await generateAiScenario(site.name, risk, w, air, living, warnings, updatedAt);
      }
    }

    // 수집실패 시 직전 정상 판정 단계와 시나리오를 유지해 복구 시 중복 판정·통계 부풀림 방지
    const lastValidLevel = (risk.level === "수집실패") ? prevValidLevel : risk.level;
    const lastValidScenario = (risk.level === "수집실패") ? prevValidScenario : scenario;

    results.push({
      name: site.name,
      dataOk: w.dataOk !== false,
      kmaFailStreak,
      airFailStreak,
      lastValidLevel,
      lastValidScenario,
      weather: w,
      air,
      living,
      warnings,
      risk,
      scenario,
      forecast,
      snowObs: pickSnowObs(snowObsBySite[site.name], prevSite, prevData.updatedAt),
      eqStatus
    });
  }

  // 6시간 쿨다운 + '관심' 2회 연속(1시간) 유지 시에만 경보 해제 푸시·이력 기록 및 쿨다운 삭제
  const alertCooldowns = (prevData && prevData.alertCooldowns && typeof prevData.alertCooldowns === "object")
    ? { ...prevData.alertCooldowns }
    : {};
  const alertReleaseTrack = (prevData && prevData.alertReleaseTrack && typeof prevData.alertReleaseTrack === "object")
    ? JSON.parse(JSON.stringify(prevData.alertReleaseTrack))
    : {};

  const releasedTargets = [];
  const releasedSiteNames = new Set();

  results.forEach(r => {
    if (r.risk.level === "수집실패" || r.dataOk === false) return;
    const currRank = levelPriority[r.risk.level] || 1;
    if (currRank >= 3) {
      alertReleaseTrack[r.name] = { highLevel: r.risk.level, normalStreak: 0 };
    } else if (alertReleaseTrack[r.name]) {
      if (r.risk.level === "관심") {
        alertReleaseTrack[r.name].normalStreak = (alertReleaseTrack[r.name].normalStreak || 0) + 1;
        if (alertReleaseTrack[r.name].normalStreak >= 2) {
          releasedTargets.push({ site: r, prevHighLevel: alertReleaseTrack[r.name].highLevel });
          releasedSiteNames.add(r.name);
          delete alertReleaseTrack[r.name];
          delete alertCooldowns[r.name]; // 정상 해제 시 쿨다운도 함께 초기화
        }
      } else {
        // '주의' 단계는 상황 종료가 아니므로 연속 카운트 초기화
        alertReleaseTrack[r.name].normalStreak = 0;
      }
    }
  });

  results.forEach(r => {
    const prevSite = (prevData.results || []).find(p => p.name === r.name);
    const prevLevel = getEffectivePrevLevel(prevSite);
    const currLevel = r.risk.level;
    const wrnStr = r.warnings.length > 0 ? r.warnings.join(",") : "없음";
    const metricsStr = `특보[${wrnStr}] / 기온 ${r.weather.temp}℃(체감 ${r.weather.feelsLike}℃) / 강수 ${r.weather.rain}mm / PM10 ${r.air.pm10} / PM2.5 ${r.air.pm25 ?? "-"} / 오존 ${r.air.o3 ?? "-"}ppm / 자외선 ${r.living.uv}`;

    if (currLevel !== "관심" && currLevel !== "수집실패" && currLevel !== prevLevel) {
      const isMitigated = (prevLevel === "경계" || prevLevel === "심각") && currLevel === "주의";
      logs.unshift({
        time: updatedAt,
        site: r.name,
        level: currLevel,
        metrics: metricsStr,
        action: isMitigated
          ? `[단계 완화] ${prevLevel} 해제 · 주의 단계로 완화 (${r.risk.action})`
          : r.risk.action
      });
    } else if (releasedSiteNames.has(r.name)) {
      const relInfo = releasedTargets.find(item => item.site.name === r.name);
      const baseLvl = relInfo?.prevHighLevel || prevLevel;
      logs.unshift({
        time: updatedAt,
        site: r.name,
        level: "해제",
        metrics: metricsStr,
        action: `[경보 해제] '관심' 2회 연속 유지 · 직전 '${baseLvl}' 경보 해제`
      });
    }
  });

  // 사업장 단계가 오르지 않은(관심) 지진도 '감지 기록'으로 1회 남김 → 6시간이 지나도 이력 확인 가능
  let eqLoggedId = prevData.eqLoggedId || "";
  if (earthquake && earthquake.id && earthquake.id !== eqLoggedId) {
    const perSite = results.map(r => {
      const eq = r.eqStatus;
      if (!eq) return null;
      return `${r.name} ${eq.distKm}km·${eq.mmiLabel || "-"}(${eq.level})`;
    }).filter(Boolean).join(" / ");
    const anyRaised = results.some(r => r.eqStatus && r.eqStatus.level !== "관심");
    logs.unshift({
      time: updatedAt,
      site: "전 사업장",
      level: anyRaised ? "주의" : "관심",
      metrics: `${earthquake.time} ${earthquake.loc} · 규모 ${earthquake.mag}${earthquake.inT ? ` · ${earthquake.inT}` : ""}`,
      action: `[지진 감지] ${anyRaised ? "일부 사업장 경보 발령(개별 기록 참조)" : "사업장 영향 없음(관심 유지)"} · ${perSite}`
    });
    eqLoggedId = earthquake.id;
  }

  if (logs.length > 500) logs.length = 500;

  await sendAlertEmails(results, prevData.results || [], alertCooldowns);
  await sendWebPushAlerts(results, prevData.results || [], alertCooldowns, releasedTargets);

  // 발송된 사업장 쿨다운 기록 갱신 (6시간 경과 항목 자동 정리)
  const nowMs = Date.now();
  const prevRankMap = {};
  (prevData.results || []).forEach(p => { prevRankMap[p.name] = levelPriority[getEffectivePrevLevel(p)] || 1; });
  results.forEach(r => {
    const currRank = levelPriority[r.risk?.level] || 1;
    const prevRank = prevRankMap[r.name] || 1;
    if (currRank >= 3 && currRank > prevRank && !isInCooldown(alertCooldowns, r.name, currRank, nowMs)) {
      alertCooldowns[r.name] = { level: r.risk.level, rank: currRank, sentAt: nowMs, sentAtStr: updatedAt };
    }
  });
  Object.keys(alertCooldowns).forEach(k => {
    if (nowMs - (alertCooldowns[k]?.sentAt || 0) >= ALERT_COOLDOWN_MS) delete alertCooldowns[k];
  });

  // 최근 48시간(30분 주기 최대 96개) 사업장별 기상·대기질 추이 누적 (오존 포함)
  const history = (prevData && prevData.history && typeof prevData.history === "object") ? prevData.history : {};
  const timeShort = `${String(kst.getUTCMonth() + 1).padStart(2, "0")}/${String(kst.getUTCDate()).padStart(2, "0")} ${String(kst.getUTCHours()).padStart(2, "0")}:${String(kst.getUTCMinutes()).padStart(2, "0")}`;

  results.forEach(r => {
    if (!Array.isArray(history[r.name])) history[r.name] = [];
    const last = history[r.name][history[r.name].length - 1];
    if (!last || last.t !== timeShort) {
      // 수집실패·직전값 유지 구간은 가짜 0값 대신 null(결측)로 기록 → 그래프에서 '수집 누락'으로 표시
      const wxValid = r.dataOk !== false && r.weather?.source !== "prev" && typeof r.weather.temp === "number";
      const num = (v) => (wxValid && typeof v === "number" && !isNaN(v)) ? v : null;
      history[r.name].push({
        t: timeShort,
        src: wxValid ? (r.weather?.source || "ncst") : "gap",
        temp: num(r.weather.temp),
        feels: num(r.weather.feelsLike),
        rain: num(r.weather.rain),
        wind: num(r.weather.wind),
        pm10: (typeof r.air.pm10 === "number" && !r.air.heldFrom) ? r.air.pm10 : null,
        pm25: (typeof r.air.pm25 === "number" && !r.air.heldFrom) ? r.air.pm25 : null,
        o3: (typeof r.air.o3 === "number" && !r.air.heldFrom) ? r.air.o3 : null
      });
      if (history[r.name].length > 96) {
        history[r.name] = history[r.name].slice(-96);
      }
    }
  });

  // 실제 경과 시간(시간 단위) 계산 (GitHub Actions 지연·건너뜀 보정)
  const elapsedHours = calcElapsedHours(prevData.updatedAt, nowMs);

  fs.writeFileSync("data.json", JSON.stringify({ updatedAt, earthquake, typhoon, results, history, alertCooldowns, alertReleaseTrack, eqLoggedId }, null, 2), "utf8");
  updateAnnualStats(results, prevData.results || [], elapsedHours);
  fs.writeFileSync("logs.json", JSON.stringify(logs, null, 2), "utf8");

  // 조치 기록 사건 갱신 → Worker 조치 기록 동기화 → 기한 경과 재알림
  try {
    const incStore = updateIncidents(loadIncidents(), results, updatedAt, nowMs);
    const synced = await syncIncidentActions(incStore, nowMs);
    if (synced) await sendSimplePush(collectIncidentReminders(incStore, nowMs));
    await sendSimplePush(await collectInspectionReminders());
    incStore.updatedAt = updatedAt;
    fs.writeFileSync(INCIDENT_FILE, JSON.stringify(incStore, null, 2), "utf8");
  } catch (e) {
    console.log(`[조치] 사건 처리 오류: ${e.message}`);
  }

  if (proxyStats.tried > 0) {
    const pl = proxyStats.placement;
    const execAt = pl ? pl.replace(/^(remote|local)-/, "") : "";
    console.log(`[우회 통계] Worker 경유 ${proxyStats.ok}/${proxyStats.tried}건 성공 · ` +
      (pl ? `실행 위치: ${execAt} (${pl.startsWith("remote") ? "배치 적용" : "배치 미적용"}) · 요청 진입: ${proxyStats.colo || "-"}`
          : `요청 진입(colo): ${proxyStats.colo || "알 수 없음"} · 배치 정보 없음(배치 설정 꺼짐)`));
  }
  console.log(`수집 완료: ${updatedAt} (경과 ${elapsedHours}h)`);
}

// ===== 조치 기록(사건) 관리 =====
// 기록 의무: 주의(보건지표)=없음 · 주의(자연재난)=확인만 · 경계=확인+조치기록 · 심각=확인+조치기록+종료보고
// 같은 사업장의 경보가 이어지는 동안은 사건 1건으로 묶고, 비대상 단계가 2회 연속(1시간)이면 종료
const INCIDENT_FILE = "incidents.json";
const TIER_RANK = { ack: 1, record: 2, report: 3 };
const TIER_LABEL = { ack: "확인", record: "조치기록", report: "종료보고" };
const ACK_DEADLINE_MIN = { ack: 12 * 60, record: 30, report: 15 };
const RECORD_DEADLINE_MIN = 120;
const SITE_CODE = { "당산(본사)": "DS", "영등포": "YD", "부산지사": "BS", "대구지사": "DG", "광주지사": "GJ" };

function classifyIncident(risk) {
  if (!risk) return null;
  const lv = risk.level;
  if (lv !== "주의" && lv !== "경계" && lv !== "심각") return null;
  const act = String(risk.action || "");
  if (lv === "주의" && act.startsWith("[보건관제]")) return null; // 미세먼지·오존·자외선은 자동 기록만
  const tier = lv === "심각" ? "report" : (lv === "경계" ? "record" : "ack");
  let kind = "EMERGENCY";
  if (/지진/.test(act)) kind = "EQ";
  else if (/대설|폭설/.test(act)) kind = "SNOW";
  else if (/폭염|온열/.test(act)) kind = "HEAT";
  else if (/한파|동파|결빙/.test(act)) kind = "COLD";
  else if (/호우|강풍|태풍|풍랑|침수|배수/.test(act)) kind = "RAIN_WIND";
  return { tier, kind };
}

function loadIncidents() {
  try {
    const j = JSON.parse(fs.readFileSync(INCIDENT_FILE, "utf8"));
    return Array.isArray(j.incidents) ? j : { incidents: [] };
  } catch {
    return { incidents: [] };
  }
}

function updateIncidents(store, results, updatedAt, nowMs) {
  const list = store.incidents;
  const stamp = String(updatedAt).replace(/[^0-9]/g, "").slice(0, 12);
  results.forEach(r => {
    if (!SITE_CODE[r.name]) return;
    if (r.risk.level === "수집실패" || r.dataOk === false) return; // 판단 보류(사건 유지)
    const cls = classifyIncident(r.risk);
    const open = list.find(i => i.site === r.name && i.status === "open");
    if (cls) {
      if (!open) {
        list.unshift({
          id: `${SITE_CODE[r.name]}-${stamp}`,
          site: r.name, kind: cls.kind, tier: cls.tier, level: r.risk.level, action: r.risk.action,
          startedAt: updatedAt, startedMs: nowMs, tierAt: updatedAt, tierMs: nowMs,
          status: "open", calmStreak: 0, ackMs: null, recordMs: null, reportMs: null, reminded: {}
        });
        console.log(`[조치] ${r.name} 사건 생성 · ${r.risk.level} · 필요 조치: ${TIER_LABEL[cls.tier]}`);
      } else {
        open.calmStreak = 0;
        if (TIER_RANK[cls.tier] > TIER_RANK[open.tier]) {
          Object.assign(open, { tier: cls.tier, kind: cls.kind, level: r.risk.level, action: r.risk.action, tierAt: updatedAt, tierMs: nowMs, reminded: {} });
          console.log(`[조치] ${r.name} 사건 격상 · ${r.risk.level} · 필요 조치: ${TIER_LABEL[cls.tier]}`);
        }
      }
    } else if (open) {
      open.calmStreak = (open.calmStreak || 0) + 1;
      if (open.calmStreak >= 2) {
        open.status = "closed";
        open.endedAt = updatedAt;
        open.endedMs = nowMs;
        console.log(`[조치] ${r.name} 사건 종료 (${open.id})`);
      }
    }
  });
  // 400일 지난 사건 정리 (전년도 비교용으로 1년 이상 보관)
  store.incidents = list.filter(i => nowMs - (i.startedMs || 0) <= 400 * 24 * 3600 * 1000);
  return store;
}

// Worker에 저장된 조치 기록을 사건에 반영(최근 7일·진행 중 사건)
async function syncIncidentActions(store, nowMs) {
  if (!PUSH_ADMIN_KEY) return false;
  const targets = store.incidents.filter(i => i.status === "open" || nowMs - (i.startedMs || 0) <= 7 * 24 * 3600 * 1000);
  if (targets.length === 0) return true;
  try {
    const ids = targets.map(i => i.id).slice(0, 60).join(",");
    const res = await fetch(`${PUSH_SERVER_URL}/actions?ids=${encodeURIComponent(ids)}`, {
      headers: { Authorization: `Bearer ${PUSH_ADMIN_KEY}` },
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const map = await res.json();
    targets.forEach(inc => {
      const entries = Array.isArray(map[inc.id]) ? map[inc.id] : [];
      const firstAt = (types) => {
        const ts = entries.filter(e => types.includes(e.type)).map(e => e.at).filter(Number.isFinite);
        return ts.length ? Math.min(...ts) : null;
      };
      inc.ackMs = firstAt(["ack", "action", "close"]);
      inc.recordMs = firstAt(["action", "close"]);
      inc.reportMs = firstAt(["close"]);
      inc.entryCount = entries.length;
    });
    return true;
  } catch (e) {
    console.log(`[조치] 조치 기록 조회 실패(알림 판단 생략): ${e.message}`);
    return false;
  }
}

// 기한이 지난 미확인·미기록 사건만 1회씩 재알림 (주의-자연재난은 알림 없음)
function collectIncidentReminders(store, nowMs) {
  const out = [];
  const min = (ms) => (nowMs - ms) / 60000;
  store.incidents.forEach(inc => {
    if (inc.tier === "ack") return;
    inc.reminded = inc.reminded || {};
    if (inc.status === "open") {
      if (!inc.ackMs && !inc.reminded.ack && min(inc.tierMs) >= ACK_DEADLINE_MIN[inc.tier]) {
        inc.reminded.ack = true;
        out.push({ inc, title: `[조치 확인 요청] ${inc.site} '${inc.level}' 경보`, body: `경보 발령 후 ${ACK_DEADLINE_MIN[inc.tier]}분이 지났지만 확인 기록이 없습니다. 대시보드에서 '확인'을 눌러 주세요.` });
      } else if (!inc.recordMs && !inc.reminded.record && min(inc.tierMs) >= RECORD_DEADLINE_MIN) {
        inc.reminded.record = true;
        out.push({ inc, title: `[조치 기록 요청] ${inc.site} '${inc.level}' 경보`, body: `발령 후 2시간이 지났습니다. 실시한 조치를 대시보드에 기록해 주세요.` });
      }
    } else if (inc.tier === "report" && !inc.reportMs && !inc.reminded.report && inc.endedMs && min(inc.endedMs) >= RECORD_DEADLINE_MIN && min(inc.endedMs) <= 3 * 24 * 60) {
      inc.reminded.report = true;
      out.push({ inc, title: `[종료 보고 요청] ${inc.site} 심각 경보 종료`, body: `경보가 종료되었습니다. 피해 유무 등 종료 보고를 대시보드에 남겨 주세요.` });
    }
  });
  return out;
}

async function sendSimplePush(messages) {
  if (messages.length === 0) return;
  if (!webpush || !VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !PUSH_ADMIN_KEY) {
    messages.forEach(m => console.log(`[조치 알림 생략(푸시 미설정)] ${m.title}`));
    return;
  }
  try {
    webpush.setVapidDetails("mailto:shs87567850@gmail.com", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    const listRes = await fetch(`${PUSH_SERVER_URL}/list`, { headers: { Authorization: `Bearer ${PUSH_ADMIN_KEY}` }, signal: AbortSignal.timeout(10000) });
    const subs = await listRes.json();
    if (!Array.isArray(subs) || subs.length === 0) return;
    for (const m of messages) {
      const payload = JSON.stringify({ title: m.title, body: m.body, url: m.url || "https://shs0128.github.io/posid-diaster-monitoring-system/#actions" });
      for (const sub of subs) {
        try { await webpush.sendNotification(sub, payload); } catch {}
      }
      console.log(`[조치 알림] ${m.title} (대상 ${subs.length}대)`);
    }
  } catch (e) {
    console.log(`[조치 알림] 발송 실패: ${e.message}`);
  }
}

// ===== 안전점검의 날 알림 =====
// 매월 4일 09시대 첫 수집: 점검 시작 알림 / 8일 09시대: 미완료 사업장 독려 (점검 기간 4~10일)
async function collectInspectionReminders() {
  const k = getKstDate();
  const day = k.getUTCDate(), hour = k.getUTCHours(), min = k.getUTCMinutes();
  if (hour !== 9 || min >= 30) return [];
  const round = `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}`;
  const month = k.getUTCMonth() + 1;
  const url = "https://shs0128.github.io/posid-diaster-monitoring-system/#inspection";
  if (day === 4) {
    return [{ title: `[안전점검의 날] ${month}월 점검을 시작해 주세요`, body: `오늘은 ${month}월 안전점검의 날입니다. 대시보드에서 사업장별 맞춤 점검 항목을 확인하고 10일까지 결과를 입력해 주세요.`, url }];
  }
  if (day === 8 && PUSH_ADMIN_KEY) {
    try {
      const res = await fetch(`${PUSH_SERVER_URL}/inspect/index`, { signal: AbortSignal.timeout(10000) });
      const index = res.ok ? await res.json() : {};
      const cur = index[round] || {};
      const pending = SITES.map(s => s.name).filter(n => !cur[n] || !cur[n].total || cur[n].done < cur[n].total);
      if (pending.length === 0) return [];
      return [{ title: `[안전점검의 날] 미완료 사업장 ${pending.length}곳`, body: `${pending.join(", ")} — ${month}월 점검이 아직 끝나지 않았습니다. 점검 기간은 ${month}/10까지입니다.`, url }];
    } catch (e) {
      console.log(`[안전점검의 날] 진행 현황 조회 실패: ${e.message}`);
    }
  }
  return [];
}

function calcElapsedHours(prevUpdatedAtStr, nowMs) {
  if (!prevUpdatedAtStr) return 0.5;
  const m = String(prevUpdatedAtStr).match(/(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/);
  if (!m) return 0.5;
  const prevMs = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+09:00`).getTime();
  if (isNaN(prevMs)) return 0.5;
  const diffH = (nowMs - prevMs) / (60 * 60 * 1000);
  if (diffH <= 0 || diffH > 3) return 0.5;
  return Number(diffH.toFixed(2));
}

// 연도별 연간 통계 파일(annual_YYYY.json) 자동 누적 함수
function updateAnnualStats(results, prevResults = [], elapsedHours = 0.5) {
  const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const year = kstNow.getUTCFullYear();
  const month = String(kstNow.getUTCMonth() + 1).padStart(2, "0");
  const mmdd = `${month}-${String(kstNow.getUTCDate()).padStart(2, "0")}`;
  const timeLabel = kstNow.toISOString().replace("T", " ").slice(0, 16) + " KST";
  const filePath = `annual_${year}.json`;

  let annual = {
    year,
    updatedAt: timeLabel,
    totalCycles: 0,
    monthlyAlerts: {}, // { "07": { "주의": 0, "경계": 0, "심각": 0 } }
    sites: {}
  };

  if (fs.existsSync(filePath)) {
    try {
      annual = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (e) {
      console.error("기존 연간 통계 파싱 실패, 새로 초기화합니다:", e.message);
    }
  }

  annual.updatedAt = timeLabel;
  annual.totalCycles = (annual.totalCycles || 0) + 1;
  if (!annual.monthlyAlerts[month]) {
    annual.monthlyAlerts[month] = { "주의": 0, "경계": 0, "심각": 0 };
  }

  // 재난 유형 분류 보조 함수
  const detectHazards = (r) => {
    const hazards = new Set();
    const text = (r.warnings || []).join(" ") + " " + (r.risk?.action || "");
    if (/지진/.test(text)) hazards.add("지진");
    if (/호우|침수/.test(text) || (r.weather?.rain >= 15)) hazards.add("집중호우");
    if (/폭염|온열/.test(text) || (r.weather?.feelsLike >= 33)) hazards.add("폭염");
    if (/한파|동파/.test(text) || (r.weather?.temp <= -10)) hazards.add("한파");
    if (/대설|폭설|눈/.test(text) || (r.weather?.pty === 3)) hazards.add("대설");
    if (/태풍|강풍/.test(text) || (r.weather?.wind >= 10)) hazards.add("강풍·태풍");
    if (/미세먼지/.test(text) || (r.air?.pm10 >= 81) || (r.air?.pm25 >= 36)) hazards.add("미세먼지");
    if (/오존/.test(text) || (typeof r.air?.o3 === "number" && r.air.o3 >= 0.091)) hazards.add("오존");
    if (hazards.size === 0 && r.risk?.level !== "관심" && r.risk?.level !== "정상") {
      hazards.add("기타기상");
    }
    return Array.from(hazards);
  };

  results.forEach((r) => {
    const name = r.name;
    if (!annual.sites[name]) {
      annual.sites[name] = {
        levelCounts: { "주의": 0, "경계": 0, "심각": 0 },
        alertDays: { "주의": [], "경계": [], "심각": [] },
        hazardDays: {}, // 재난유형별 발생 일자(MM-DD) 배열
        extremes: {
          maxTemp: { val: -999, at: "" },
          minTemp: { val: 999, at: "" },
          maxFeelsLike: { val: -999, at: "" },
          maxRain: { val: 0, at: "" },
          maxWind: { val: 0, at: "" },
          maxPm10: { val: 0, at: "" },
          maxPm25: { val: 0, at: "" },
          maxO3: { val: 0, at: "" }
        }
      };
    }

    const s = annual.sites[name];
    if (!s.durationHours) s.durationHours = { "주의": 0, "경계": 0, "심각": 0 };
    const lvl = r.risk?.level;
    const prevSite = (prevResults || []).find(p => p.name === name);
    const prevLvl = getEffectivePrevLevel(prevSite);

    // 1) 주의·경계·심각 누적: 단계 상승(격상) 시점만 발령 건수 집계 + 실제 경과시간(elapsedHours) 누적 + 발생 일수
    const rankMap = { "관심": 1, "정상": 1, "주의": 2, "경계": 3, "심각": 4 };
    if (lvl === "주의" || lvl === "경계" || lvl === "심각") {
      const currRank = rankMap[lvl] || 1;
      const prevRank = rankMap[prevLvl] || 1;
      if (currRank > prevRank) {
        s.levelCounts[lvl] = (s.levelCounts[lvl] || 0) + 1;
        annual.monthlyAlerts[month][lvl] = (annual.monthlyAlerts[month][lvl] || 0) + 1;
      }
      s.durationHours[lvl] = Number(((s.durationHours[lvl] || 0) + elapsedHours).toFixed(2));

      if (!s.alertDays[lvl].includes(mmdd)) {
        s.alertDays[lvl].push(mmdd);
      }

      detectHazards(r).forEach((hz) => {
        if (!s.hazardDays[hz]) s.hazardDays[hz] = [];
        if (!s.hazardDays[hz].includes(mmdd)) s.hazardDays[hz].push(mmdd);
      });
    }

    // 2) 기상·대기질 연간 극값 갱신
    const w = r.weather || {};
    const a = r.air || {};
    if (typeof w.temp === "number") {
      if (w.temp > s.extremes.maxTemp.val) s.extremes.maxTemp = { val: w.temp, at: timeLabel };
      if (w.temp < s.extremes.minTemp.val) s.extremes.minTemp = { val: w.temp, at: timeLabel };
    }
    if (typeof w.feelsLike === "number" && w.feelsLike > s.extremes.maxFeelsLike.val) {
      s.extremes.maxFeelsLike = { val: w.feelsLike, at: timeLabel };
    }
    if (typeof w.rain === "number" && w.rain > s.extremes.maxRain.val) {
      s.extremes.maxRain = { val: w.rain, at: timeLabel };
    }
    if (typeof w.wind === "number" && w.wind > s.extremes.maxWind.val) {
      s.extremes.maxWind = { val: w.wind, at: timeLabel };
    }
    if (typeof a.pm10 === "number" && a.pm10 > s.extremes.maxPm10.val) {
      s.extremes.maxPm10 = { val: a.pm10, at: timeLabel };
    }
    if (typeof a.pm25 === "number" && a.pm25 > s.extremes.maxPm25.val) {
      s.extremes.maxPm25 = { val: a.pm25, at: timeLabel };
    }
    if (!s.extremes.maxSnow) s.extremes.maxSnow = { val: 0, at: "", stn: "" };
    if (typeof r.snowObs?.depth === "number" && r.snowObs.depth > s.extremes.maxSnow.val) {
      s.extremes.maxSnow = { val: r.snowObs.depth, at: timeLabel, stn: r.snowObs.stnName };
    }
    if (!s.extremes.maxO3) s.extremes.maxO3 = { val: 0, at: "" };
    if (typeof a.o3 === "number" && a.o3 > s.extremes.maxO3.val) {
      s.extremes.maxO3 = { val: a.o3, at: timeLabel };
    }
  });

  fs.writeFileSync(filePath, JSON.stringify(annual, null, 2), "utf8");
  console.log(`연간 통계 업데이트 완료: ${filePath}`);
}

main();
