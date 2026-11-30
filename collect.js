const fs = require("fs");

// ==========================================
// [설정] GitHub Secrets에서 API 키 자동 로드
// ==========================================
const KMA_API_KEY    = process.env.KMA_API_KEY || "";
const WRN_API_KEY    = process.env.WRN_API_KEY || "";
const AIR_API_KEY    = process.env.AIR_API_KEY || "";
const LIVING_API_KEY = process.env.LIVING_API_KEY || "";
const MOIS_API_KEY   = process.env.MOIS_API_KEY || "";

// 네이버 폼 등 사전점검표 URL (실제 링크로 교체)
const CHECKLIST_URLS = {
  HEAT: "https://naver.me/폭염_점검표",
  COLD: "https://naver.me/한파_점검표",
  RAIN_WIND: "https://naver.me/풍수해_점검표",
  DUST: "https://naver.me/미세먼지_점검표",
  HYGIENE: "https://naver.me/구내식당_식중독_점검표",
  UV: "https://naver.me/옥외작업_자외선_점검표",
  EMERGENCY: "https://naver.me/긴급재난_점검표"
};

// 5개 사업장 정보 (실제 소재지 기준 좌표·측정소·기상특보 권역 정밀 필터링)
const SITES = [
  {
    name: "당산(본사)", nx: 58, ny: 126, keyword: "영등포구", sido: "서울", station: "영등포구", areaNo: "1156000000",
    wrnKeys: ["서울서남권"], wrnParent: "서울", wrnSubKeys: ["서남권", "영등포"]
  },
  {
    name: "영등포", nx: 58, ny: 126, keyword: "영등포구", sido: "서울", station: "영등포구", areaNo: "1156000000",
    wrnKeys: ["서울서남권"], wrnParent: "서울", wrnSubKeys: ["서남권", "영등포"]
  },
  {
    name: "부산지사", nx: 97, ny: 74, keyword: "부산", sido: "부산", station: "광복동", areaNo: "2611000000",
    wrnKeys: ["부산서부"], wrnParent: "부산", wrnSubKeys: ["서부", "중구"], wrnExclude: ["바다"]
  },
  {
    name: "대구지사", nx: 89, ny: 90, keyword: "대구", sido: "대구", station: "대명동", areaNo: "2720000000",
    wrnKeys: ["대구"], wrnParent: "대구", wrnSubKeys: ["군위제외", "군위 제외", "남구"]
  },
  {
    name: "광주지사", nx: 58, ny: 74, keyword: "광주", sido: "광주", station: "농성동", areaNo: "2900000000",
    wrnKeys: ["광주"], wrnParent: "전남광주", wrnSubKeys: ["광주", "광주권", "서구", "동구", "남구", "북구", "광산구"], wrnExclude: ["경기"]
  }
];

// 한국 시간(KST, UTC+9) 계산 유틸
function getKstParts(offsetMs = 0) {
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000 + offsetMs);
  return {
    yyyy: String(kst.getUTCFullYear()),
    mm: String(kst.getUTCMonth() + 1).padStart(2, "0"),
    dd: String(kst.getUTCDate()).padStart(2, "0"),
    hh: String(kst.getUTCHours()).padStart(2, "0"),
    min: String(kst.getUTCMinutes()).padStart(2, "0"),
    monthNum: kst.getUTCMonth() + 1,
    hourNum: kst.getUTCHours()
  };
}

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch (e) {
    console.error(`${filePath} 읽기 오류:`, e.message);
  }
  return fallback;
}

// ==========================================
// [자동 계산식] 체감온도 & 식중독 위험지수
// ==========================================
function calcFeelsLike(temp, reh, windMs, month) {
  if (typeof temp !== "number") return "-";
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

function calcFoodIndex(temp, reh) {
  if (typeof temp !== "number" || typeof reh !== "number") return "-";
  const score = Math.round((temp * 2.2) + (reh * 0.35) - 10);
  return Math.min(100, Math.max(0, score));
}

// ==========================================
// [API 호출 함수들]
// ==========================================
async function fetchKmaWeather(nx, ny) {
  if (!KMA_API_KEY) return { temp: "-", reh: "-", rain: 0, wind: 0, feelsLike: "-" };
  const t = getKstParts(-60 * 60 * 1000); // 1시간 전 정시 실황
  const url = `https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getUltraSrtNcst`
    + `?serviceKey=${encodeURIComponent(KMA_API_KEY)}`
    + `&numOfRows=10&pageNo=1&dataType=JSON`
    + `&base_date=${t.yyyy}${t.mm}${t.dd}&base_time=${t.hh}00&nx=${nx}&ny=${ny}`;

  try {
    const res = await fetch(url);
    const data = await res.json();
    const items = data.response?.body?.items?.item || [];
    let temp = "-", reh = "-", rain = 0, wind = 0;
    items.forEach(item => {
      if (item.category === "T1H") temp = parseFloat(item.obsrValue);
      if (item.category === "REH") reh = parseFloat(item.obsrValue);
      if (item.category === "RN1") rain = parseFloat(item.obsrValue);
      if (item.category === "WSD") wind = parseFloat(item.obsrValue);
    });
    const feelsLike = calcFeelsLike(temp, reh, wind, t.monthNum);
    return { temp, reh, rain, wind, feelsLike };
  } catch (e) {
    console.error("기상청 API 오류:", e.message);
    return { temp: "-", reh: "-", rain: 0, wind: 0, feelsLike: "-" };
  }
}

async function fetchWeatherWarnings() {
  if (!WRN_API_KEY) return "";
  const url = `https://apis.data.go.kr/1360000/WthrWrnInfoService/getPwnStatus`
    + `?serviceKey=${encodeURIComponent(WRN_API_KEY)}&numOfRows=10&pageNo=1&dataType=JSON`;

  try {
    const res = await fetch(url);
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

async function fetchAirQuality(sido, station) {
  if (!AIR_API_KEY) return { pm10: "-", pm25: "-" };
  const url = `https://apis.data.go.kr/B552584/ArpltnInforInqireSvc/getCtprvnRltmMesureDnsty`
    + `?serviceKey=${encodeURIComponent(AIR_API_KEY)}`
    + `&returnType=json&numOfRows=50&pageNo=1&sidoName=${encodeURIComponent(sido)}&ver=1.0`;

  try {
    const res = await fetch(url);
    const data = await res.json();
    const items = data.response?.body?.items || [];
    let target = items.find(i => i.stationName.includes(station) && i.pm10Value !== "-");
    if (!target) target = items.find(i => i.pm10Value && i.pm10Value !== "-");
    if (!target) return { pm10: "-", pm25: "-" };

    return {
      pm10: isNaN(Number(target.pm10Value)) ? "-" : Number(target.pm10Value),
      pm25: isNaN(Number(target.pm25Value)) ? "-" : Number(target.pm25Value)
    };
  } catch (e) {
    console.error(`에어코리아 API 오류(${sido}):`, e.message);
    return { pm10: "-", pm25: "-" };
  }
}

async function fetchLivingIndex(areaNo) {
  if (!LIVING_API_KEY) return { uv: "-", food: "-" };
  const offsets = [0, -3 * 60 * 60 * 1000];

  for (const offset of offsets) {
    const t = getKstParts(offset);
    const hh = String(Math.floor(t.hourNum / 3) * 3).padStart(2, "0");
    const timeStr = `${t.yyyy}${t.mm}${t.dd}${hh}`;

    const uvUrl = `https://apis.data.go.kr/1360000/LivingWthrIdxServiceV4/getUVIdxV4`
      + `?serviceKey=${encodeURIComponent(LIVING_API_KEY)}&areaNo=${areaNo}&time=${timeStr}&dataType=JSON&numOfRows=10&pageNo=1`;

    try {
      const res = await fetch(uvUrl);
      const data = await res.json();
      const item = data.response?.body?.items?.item?.[0];
      if (item) {
        const val = item.h0 !== "" && item.h0 !== undefined ? item.h0 : item.h3;
        if (val !== "" && val !== undefined) return { uv: Number(val), food: "-" };
      }
    } catch (e) {
      console.error(`자외선 API 오류(${timeStr}):`, e.message);
    }
  }
  return { uv: "-", food: "-" };
}

async function fetchEmergencyMessages() {
  if (!MOIS_API_KEY) return [];
  const url = `https://apis.data.go.kr/1741000/DisasterMsg3/getDisasterMsg1List`
    + `?serviceKey=${encodeURIComponent(MOIS_API_KEY)}&pageNo=1&numOfRows=20&type=json`;

  try {
    const res = await fetch(url);
    const data = await res.json();
    const rows = data.DisasterMsg?.[1]?.row || [];
    return rows.map(r => ({
      location: r.location_name || "",
      text: r.msg || "",
      date: r.create_date || ""
    }));
  } catch (e) {
    console.error("행안부 API 오류:", e.message);
    return [];
  }
}

function evaluateRisk(w, air, living, warnings, matchedMsg) {
  const hasSevereWrn = warnings.some(t => t.includes("경보"));
  const hasAdvisoryWrn = warnings.some(t => t.includes("주의보"));

  if (matchedMsg) {
    return { level: "경계", color: "#f97316", badge: "bg-orange", action: "관할 구역 재난문자 수신 - 즉시 현장 확인", checklist: CHECKLIST_URLS.EMERGENCY };
  }
  if (hasSevereWrn) {
    return { level: "경계", color: "#f97316", badge: "bg-orange", action: `공식 기상경보(${warnings.join(", ")}) 발효 - 비상대응 매뉴얼 가동`, checklist: CHECKLIST_URLS.EMERGENCY };
  }
  if (w.rain >= 30 || w.wind >= 14) {
    return { level: "경계", color: "#f97316", badge: "bg-orange", action: "호우/강풍 주의 - 배수로 및 옥외시설 점검", checklist: CHECKLIST_URLS.RAIN_WIND };
  }
  if ((typeof air.pm10 === "number" && air.pm10 >= 151) || (typeof air.pm25 === "number" && air.pm25 >= 76)) {
    return { level: "경계", color: "#f97316", badge: "bg-orange", action: "미세먼지 매우나쁨 - 옥외작업 중지 및 방진마스크 지급", checklist: CHECKLIST_URLS.DUST };
  }
  if (hasAdvisoryWrn) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: `기상주의보(${warnings.join(", ")}) 발효 - 사전 예방점검 실시`, checklist: CHECKLIST_URLS.RAIN_WIND };
  }
  if (typeof w.feelsLike === "number" && w.feelsLike >= 33) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: `체감온도 ${w.feelsLike}℃(폭염) - 조리실·현장 휴게시간 부여`, checklist: CHECKLIST_URLS.HEAT };
  }
  if (typeof w.feelsLike === "number" && w.feelsLike <= -10) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: `체감온도 ${w.feelsLike}℃(한파) - 동파 및 출입구 결빙 점검`, checklist: CHECKLIST_URLS.COLD };
  }
  if (typeof living.food === "number" && living.food >= 71) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: "식중독 경고/위험 - 구내식당 식자재·조리도구 위생 점검", checklist: CHECKLIST_URLS.HYGIENE };
  }
  if (typeof living.uv === "number" && living.uv >= 8) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: "자외선 매우높음 - 시설·미화 옥외작업자 차광·휴식 조치", checklist: CHECKLIST_URLS.UV };
  }
  if ((typeof air.pm10 === "number" && air.pm10 >= 81) || (typeof air.pm25 === "number" && air.pm25 >= 36)) {
    return { level: "주의", color: "#eab308", badge: "bg-yellow", action: "미세먼지 나쁨 - 시설·미화 옥외작업자 마스크 착용 권고", checklist: CHECKLIST_URLS.DUST };
  }
  return { level: "정상", color: "#22c55e", badge: "bg-green", action: "특이사항 없음 (정상 근무)", checklist: "" };
}

// ==========================================
// [메인 실행] 수집 → 이력 누적 → JSON 저장
// ==========================================
async function main() {
  const now = getKstParts();
  const updatedAt = `${now.yyyy}-${now.mm}-${now.dd} ${now.hh}:${now.min} (KST)`;

  const [messages, wrnText] = await Promise.all([
    fetchEmergencyMessages(),
    fetchWeatherWarnings()
  ]);

  const results = [];
  for (const site of SITES) {
    const [w, air, living] = await Promise.all([
      fetchKmaWeather(site.nx, site.ny),
      fetchAirQuality(site.sido, site.station),
      fetchLivingIndex(site.areaNo)
    ]);
    living.food = calcFoodIndex(w.temp, w.reh);
    const warnings = parseSiteWarnings(wrnText, site);
    const matched = messages.find(m => m.location.includes(site.keyword));
    results.push({
      name: site.name,
      weather: w,
      air,
      living,
      warnings,
      risk: evaluateRisk(w, air, living, warnings, matched)
    });
  }

  // 이전 상태와 비교해 '주의'·'경계' 신규 발생 시 logs.json에 자동 기록
  const prevData = readJsonSafe("data.json", {});
  const lastStates = prevData.lastStates || {};
  const logs = readJsonSafe("logs.json", []);

  results.forEach(r => {
    const prevLevel = lastStates[r.name] || "정상";
    const currLevel = r.risk.level;
    if (currLevel !== "정상" && currLevel !== prevLevel) {
      const wrnStr = r.warnings.length > 0 ? r.warnings.join(",") : "없음";
      logs.unshift({
        time: updatedAt,
        site: r.name,
        level: currLevel,
        metrics: `특보[${wrnStr}] / 기온 ${r.weather.temp}℃(체감 ${r.weather.feelsLike}℃) / 강수 ${r.weather.rain}mm / PM10 ${r.air.pm10} / 자외선 ${r.living.uv} / 식중독 ${r.living.food}`,
        action: r.risk.action
      });
    }
    lastStates[r.name] = currLevel;
  });

  if (logs.length > 1000) logs.length = 1000;

  fs.writeFileSync("data.json", JSON.stringify({ updatedAt, results, messages: messages.slice(0, 5), lastStates }, null, 2), "utf8");
  fs.writeFileSync("logs.json", JSON.stringify(logs, null, 2), "utf8");
  console.log(`수집 완료: ${updatedAt} (누적 이력 ${logs.length}건)`);
}

main().catch(err => {
  console.error("치명적 오류:", err);
  process.exit(1);
});