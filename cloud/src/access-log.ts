// アクセスの記録。Worker に届いたリクエスト1つにつき1行を Workers Logs に残し、
// 「普通の遊び」「AIエージェント」「攻撃の下見」をあとから見分けられるようにする(見方は cloud/README.md)。
// ここでは記録だけをして、止めることはしない。
// 参加コード・招待コード・合言葉・名前・本文は書かない。IPアドレスは下の桁を落とした範囲(net)だけにする。

/** 何のためのリクエストか */
export type Kind = "open" | "queue" | "room_create" | "room" | "teacher_create" | "teacher" | "mcp" | "feedback" | "other";
/**
 * 気にすべき兆候
 * - none: 普通
 * - scan: このアプリに無い、攻撃の下見でよく狙われるファイルを探している
 * - guess: コードや鍵が違う(打ち間違い・期限切れでも出る。同じ net から何十件も続けば当て推量)
 * - limited: 回数制限で断った
 * - notfound: それ以外の、無い場所へのアクセス
 * - error: サーバー側の失敗(攻撃ではなく不具合の疑い)
 */
export type Sign = "none" | "scan" | "guess" | "limited" | "notfound" | "error";

/** 応答の番号だけでは分からないことを、処理の途中で書き留める */
export interface Note {
  limited?: boolean;
  guess?: boolean;
}

export interface AccessEntry {
  log: "access";
  kind: Kind;
  sign: Sign;
  status: number;
  method: string;
  path: string;
  country: string;
  asn: number;
  /** 回線の持ち主。家庭の回線なら通信会社、ボットならクラウド業者の名前になりやすい */
  org: string;
  net: string;
  ua: string;
  ms: number;
}

const ROUTES: [RegExp, Kind, string][] = [
  [/^\/api\/health$/, "open", "/api/health"],
  [/^\/api\/queue$/, "queue", "/api/queue"],
  [/^\/api\/rooms$/, "room_create", "/api/rooms"],
  [/^\/api\/rooms\/[^/]+\/ws$/, "room", "/api/rooms/:id/ws"],
  [/^\/api\/teacher$/, "teacher_create", "/api/teacher"],
  [/^\/api\/teacher\/[^/]+\/mcp$/, "mcp", "/api/teacher/:id/mcp"],
  [/^\/api\/teacher\/[^/]+\/ws$/, "teacher", "/api/teacher/:id/ws"],
  [/^\/api\/teacher\/[^/]+\/revoke$/, "teacher", "/api/teacher/:id/revoke"],
  [/^\/mcp$/, "mcp", "/mcp"],
  [/^\/api\/feedback$/, "feedback", "/api/feedback"],
];

/** 攻撃の下見で定番の行き先。/.well-known/ は MCP のクライアントや検索エンジンも普通に見に来るので含めない */
const SCAN =
  /\.(php\d?|aspx?|jsp|cgi|env|sql|bak|ini|ya?ml|zip|tar|gz|pem|key)(\W|$)|\/\.(env|git|aws|ssh|svn|vscode|ds_store|htaccess)|\/(wp-|wordpress|xmlrpc|phpmyadmin|pma|cgi-bin|actuator|vendor\/|owa\/|autodiscover|boaform|hnap1|solr|jenkins|manager\/html|server-status|_ignition|telescope)|\.\.[/\\]|%2e%2e|\/etc\/passwd/i;

export function route(pathname: string): { kind: Kind; path: string } {
  for (const [re, kind, path] of ROUTES) if (re.test(pathname)) return { kind, path };
  // 知らない場所は、何を探しに来たかが手がかりなので残す。コードが入りうる所だけ伏せる
  const path = pathname.replace(/^(\/api\/(?:rooms|teacher)\/)[^/]+/, "$1:id");
  return { kind: "other", path: path.slice(0, 120) };
}

/** IPv4 は /24、IPv6 は /48 まで。同じ相手からの集中が分かり、1台までは特定しない */
export function netOf(ip: string | null): string {
  if (!ip) return "";
  const v4 = ip.match(/^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.\d+$/i);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (!ip.includes(":")) return "";
  const [head, tail] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `${full.slice(0, 3).map((x) => parseInt(x, 16).toString(16)).join(":")}::/48`;
}

export function signOf(kind: Kind, pathname: string, status: number, note: Note): Sign {
  if (note.limited) return "limited";
  if (kind === "other" && SCAN.test(pathname)) return "scan";
  if (note.guess) return "guess";
  // 部屋・リンクが無い、合言葉が違う
  if ((kind === "room" || kind === "teacher" || kind === "mcp") && (status === 403 || status === 404)) return "guess";
  if (status >= 500) return "error";
  if (kind === "other") return "notfound";
  return "none";
}

export function accessEntry(req: Request, status: number, ms: number, note: Note): AccessEntry {
  const { pathname } = new URL(req.url);
  const { kind, path } = route(pathname);
  const sign = signOf(kind, pathname, status, note);
  const cf = (req.cf ?? {}) as { country?: string; asn?: number; asOrganization?: string };
  // 感想は「IPアドレスを保存しない」約束なので、届いた感想と相手を結びつけられる情報を残さない
  const anonymous = kind === "feedback" && sign === "none";
  return {
    log: "access",
    kind,
    sign,
    status,
    method: req.method,
    path,
    country: cf.country ?? "",
    asn: anonymous ? 0 : (cf.asn ?? 0),
    org: anonymous ? "" : (cf.asOrganization ?? ""),
    net: anonymous ? "" : netOf(req.headers.get("cf-connecting-ip")),
    ua: anonymous ? "" : (req.headers.get("user-agent") ?? "").slice(0, 160),
    ms,
  };
}
