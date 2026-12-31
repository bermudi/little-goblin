export interface TinyAsrArtifact {
	readonly file: string;
	readonly sha256: string;
	readonly url: string;
}

export interface TinyAsrModelArtifact {
	readonly file: string;
	readonly sha256: string;
	readonly langs: readonly string[];
}

const HF_COMMIT = "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239";
const GITHUB_COMMIT = "c2e03f26442ab2e4b9e14c3919a85eede2f86d84";
const HF_BASE = `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${HF_COMMIT}/models/`;

export const TINYASR_ARTIFACTS = {
	wasm: {
		file: "tinyasr.wasm",
		sha256: "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7",
		url: `https://raw.githubusercontent.com/dkaraush/tinyasr/${GITHUB_COMMIT}/web/tinyasr.wasm`,
	},
	vad: {
		file: "silero_vad.onnx.gz",
		sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
		url: `${HF_BASE}silero_vad.onnx.gz`,
	},
	para: {
		file: "tinypar.tpar.gz",
		sha256: "cc84c450dd4e4fd84932e09f1e4154cced22ce2026a2e949d26ceeca072a4d50",
		url: `${HF_BASE}tinypar.tpar.gz`,
	},
	lid: {
		file: "tinylid.bin.gz",
		sha256: "40237963d6012b31ac8a62a3efe887f0a1a1a07ed6dd99bf0b3e48b739029876",
		url: `${HF_BASE}tinylid.bin.gz`,
	},
} as const satisfies Record<string, TinyAsrArtifact>;

export const TINYASR_MODELS: readonly TinyAsrModelArtifact[] = [
	{
		file: "en-ru-uk.tzf.gz",
		sha256: "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53",
		langs: ["en", "ru", "uk"],
	},
	{
		file: "en-es-it-pt.tzf.gz",
		sha256: "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20",
		langs: ["en", "es", "it", "pt"],
	},
	{
		file: "fr-de.tzf.gz",
		sha256: "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226",
		langs: ["fr", "de"],
	},
	{
		file: "nl-sv-no-da-is-af.tzf.gz",
		sha256: "f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234",
		langs: ["nl", "sv", "no-Bokmål", "no-Nynorsk", "da", "is", "af"],
	},
	{
		file: "pl-cs-sk.tzf.gz",
		sha256: "66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd",
		langs: ["pl", "cs", "sk"],
	},
	{
		file: "am.tzf.gz",
		sha256: "51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827",
		langs: ["am"],
	},
	{
		file: "ar.tzf.gz",
		sha256: "ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3",
		langs: ["ar", "ar-EG", "ar-Levantine", "ar-Gulf", "ar-IQ", "ar-MA", "ar-DZ", "ar-TN", "ar-LY", "ar-SD", "ar-YE", "ar-MR"],
	},
	{
		file: "be.tzf.gz",
		sha256: "550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744",
		langs: ["be"],
	},
	{
		file: "bg-sr-hr-bs-sl-mk.tzf.gz",
		sha256: "5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189",
		langs: ["bg", "sr", "sr_latn", "hr", "bs", "sl", "mk"],
	},
	{
		file: "bn.tzf.gz",
		sha256: "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791",
		langs: ["bn"],
	},
	{
		file: "el.tzf.gz",
		sha256: "d3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361",
		langs: ["el"],
	},
	{
		file: "en-km.tzf.gz",
		sha256: "3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590",
		langs: ["en", "km"],
	},
	{
		file: "fa.tzf.gz",
		sha256: "88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f",
		langs: ["fa"],
	},
	{
		file: "gu-bn-pa-si-or-as.tzf.gz",
		sha256: "5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d",
		langs: ["gu", "bn", "pa", "si", "or", "as"],
	},
	{
		file: "he.tzf.gz",
		sha256: "dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365",
		langs: ["he"],
	},
	{
		file: "hi-mr-ur.tzf.gz",
		sha256: "e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed",
		langs: ["hi", "hi-Deva", "mr", "mr-Deva", "ur"],
	},
	{
		file: "hu-fi-et.tzf.gz",
		sha256: "1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353",
		langs: ["hu", "fi", "et"],
	},
	{
		file: "id-ms.tzf.gz",
		sha256: "5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac",
		langs: ["id", "ms"],
	},
	{
		file: "ja.tzf.gz",
		sha256: "a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7",
		langs: ["ja", "ja-Hira", "ja-Kana"],
	},
	{
		file: "ka-hy.tzf.gz",
		sha256: "28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b",
		langs: ["ka", "hy"],
	},
	{
		file: "kk-ky.tzf.gz",
		sha256: "9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12",
		langs: ["kk", "ky"],
	},
	{
		file: "ko.tzf.gz",
		sha256: "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0",
		langs: ["ko"],
	},
	{
		file: "ku.tzf.gz",
		sha256: "142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8",
		langs: ["ku-Kurmanji", "ku-Sorani"],
	},
	{
		file: "lt-lv.tzf.gz",
		sha256: "908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991",
		langs: ["lt", "lv"],
	},
	{
		file: "mn.tzf.gz",
		sha256: "4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295",
		langs: ["mn"],
	},
	{
		file: "my.tzf.gz",
		sha256: "d0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce",
		langs: ["my"],
	},
	{
		file: "ro-sq.tzf.gz",
		sha256: "3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91",
		langs: ["ro", "sq"],
	},
	{
		file: "ta-te-kn-ml.tzf.gz",
		sha256: "650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853",
		langs: ["ta", "te", "kn", "ml"],
	},
	{
		file: "tg.tzf.gz",
		sha256: "362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69",
		langs: ["tg"],
	},
	{
		file: "th-lo.tzf.gz",
		sha256: "0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8",
		langs: ["th", "lo"],
	},
	{
		file: "tk.tzf.gz",
		sha256: "17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967",
		langs: ["tk"],
	},
	{
		file: "tr-az.tzf.gz",
		sha256: "8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78",
		langs: ["tr", "az"],
	},
	{
		file: "tt-ba.tzf.gz",
		sha256: "3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052",
		langs: ["tt", "ba"],
	},
	{
		file: "uz.tzf.gz",
		sha256: "28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546",
		langs: ["en", "uz-Latn", "uz-Latin-Russian", "uz-Cyrl"],
	},
	{
		file: "vi.tzf.gz",
		sha256: "57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe",
		langs: ["vi"],
	},
	{
		file: "yue.tzf.gz",
		sha256: "8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e",
		langs: ["yue"],
	},
	{
		file: "zh.tzf.gz",
		sha256: "533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59",
		langs: ["zh-Hans", "zh-Hant"],
	},
];

export function tinyasrModelUrl(file: string): string {
	return `${HF_BASE}${file}`;
}

const ROUTES = new Map<string, { model: string; code: string }>();
for (const model of TINYASR_MODELS) {
	for (const code of model.langs) {
		if (!ROUTES.has(code)) ROUTES.set(code, { model: model.file, code });
	}
}
const ALIASES: Record<string, string> = {
	zh: "zh-Hans",
	uz: "uz-Latn",
	no: "no-Bokmål",
	ku: "ku-Kurmanji",
	"sr-Latn": "sr_latn",
};
for (const [alias, code] of Object.entries(ALIASES)) {
	for (const route of ROUTES.values()) {
		if (route.code === code) {
			ROUTES.set(alias, route);
			break;
		}
	}
}

export function tinyasrRoute(language: string): { model: string; code: string } | undefined {
	return ROUTES.get(language);
}

export const TINYASR_LANGUAGES: readonly string[] = [...ROUTES.keys()].sort();
export const TINYASR_LANGUAGE_SET: ReadonlySet<string> = new Set(TINYASR_LANGUAGES);

export const TINYASR_LID_CANDIDATES = (() => {
	const seen = new Set<string>();
	const codes: string[] = [];
	for (const model of TINYASR_MODELS) {
		for (const code of model.langs) {
			if (seen.has(code)) continue;
			seen.add(code);
			codes.push(code);
		}
	}
	return codes.join(",");
})();
