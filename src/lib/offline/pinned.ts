/**
 * Files the app fetches from jsDelivr on demand (OCR engine and language data, the
 * Chinese/Japanese and Korean fonts), each with the SHA-256 and size of the exact
 * file published in its npm package. A download that does not match is discarded,
 * both here (lib/offline/verify.ts) and in the service worker, which gets this table
 * at build time (vite.config.ts) and never keeps a file that fails the check.
 *
 * Changing a version means changing its hashes. To get them, download the npm
 * tarball, check it against `npm view <name>@<version> dist.integrity`, unpack it and
 * run `sha256sum` on the file. tests/offline.test.ts checks every URL the app
 * builds is listed here, and the hashes against the copies in node_modules.
 */

export interface Pin {
  sha256: string;
  size: number;
}

export const CDN = 'https://cdn.jsdelivr.net/npm';

export const TESSERACT_VERSION = '7.0.0';
export const TESSERACT_CORE_VERSION = '7.0.0';
export const TESSDATA_VERSION = '1.0.0';
const FONTS = `${CDN}/@expo-google-fonts`;

export const OCR_WORKER_URL = `${CDN}/tesseract.js@${TESSERACT_VERSION}/dist/worker.min.js`;
export const OCR_CORE_DIR = `${CDN}/tesseract.js-core@${TESSERACT_CORE_VERSION}`;
export const ocrLangUrl = (lang: string) => `${CDN}/@tesseract.js-data/${lang}@${TESSDATA_VERSION}/4.0.0_best_int/${lang}.traineddata.gz`;

/** The on-demand fonts (lib/fonts.ts). */
export const CDN_FONT_URLS = {
  cjk: `${FONTS}/noto-sans-sc@0.4.3/400Regular/NotoSansSC_400Regular.ttf`,
  cjkBold: `${FONTS}/noto-sans-sc@0.4.3/700Bold/NotoSansSC_700Bold.ttf`,
  kr: `${FONTS}/noto-sans-kr@0.4.3/400Regular/NotoSansKR_400Regular.ttf`,
  krBold: `${FONTS}/noto-sans-kr@0.4.3/700Bold/NotoSansKR_700Bold.ttf`,
} as const;

const pin = (sha256: string, size: number): Pin => ({ sha256, size });

export const CDN_PINS: Record<string, Pin> = {
  [OCR_WORKER_URL]: pin('576b7df7e3393e137e51849357c9adb53fe7ac1bb69bfa06cf3d61520f182c6d', 111307),
  [`${OCR_CORE_DIR}/tesseract-core-lstm.wasm.js`]: pin('eef5f8b2f8e20e150680b20adaec4a60babafee3adbe8a94583c81fee46e8680', 3896484),
  [`${OCR_CORE_DIR}/tesseract-core-simd-lstm.wasm.js`]: pin('c58b46a4c796c0b8afccf77591d5b875b6896b45d402bbce8caa6f5362447b38', 3899472),
  [`${OCR_CORE_DIR}/tesseract-core-relaxedsimd-lstm.wasm.js`]: pin('861a536cf9ef8e63cb644d57bab39c388f37f7d6b6f60024b741c5f6b39a59b3', 3905767),
  [ocrLangUrl('deu')]: pin('306c4280d0cbed46fbff727486bd43b92730181bae80f56941a091f363bdf28b', 1333102),
  [ocrLangUrl('eng')]: pin('45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91', 2952873),
  [ocrLangUrl('fra')]: pin('d611139672b3752c7097e671e4a1d9209dfd37f2aeb081ef6487fba3351e9255', 707406),
  [ocrLangUrl('ita')]: pin('f702fcfad297ce028ede3626d1467b67939f23ff23595f9badd54681cf25a4d3', 1660998),
  [ocrLangUrl('spa')]: pin('40be52f97b5d4eb7460073dc1f94cd546b27150333c0bf854ed7e7132db6bceb', 2100190),
  [ocrLangUrl('nld')]: pin('a2d904b6ddc4feb0d31ecfcd7361a554102e7aa2e278c54f4fc029e0d0815571', 3005696),
  [ocrLangUrl('pol')]: pin('a20fdec4ff99d8f8e84c708da3e42a4e935c26863055a0ed88aef5c66a59b91b', 2642356),
  [CDN_FONT_URLS.cjk]: pin('d45f67f0a7c0ca3f256950777ce6a61cc7ce5f9696d02900cbbaac25f8aa7d16', 10559284),
  [CDN_FONT_URLS.cjkBold]: pin('9a38ae0ab28cd5a256f9ea8e00dedc688aac17f7915fcb000572990afa956b96', 10549020),
  [CDN_FONT_URLS.kr]: pin('8cbc9b353bb9ce848fd69bb6a507319dfacc659cf5fd643db5d88f3c4970e1dd', 6185868),
  [CDN_FONT_URLS.krBold]: pin('4ffa20c272ae6d689f7c8d34ff9c8039a326e9c334d9fc8852b2a7396227d077', 6183932),
};
