/** True for object records, excluding arrays and null. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip control and formatting characters from untrusted single-line text. */
export function stripControlChars(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}]/gu, "");
}

/** Lowercase alphanumeric runs, so `qwen38-heretic_q4` reads as `qwen38`, `heretic`, `q4`. */
function modelTokens(text: string): string[] {
	return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * True when a response model is the selected id cut short at a token boundary: a provider that
 * reports `qwen38-heretic` for `qwen38-heretic-gsq-iq3s_llamacpp_256k` has dropped the quantization,
 * backend and context suffix, not switched models. Whole tokens must match, so `qwen3` is not a
 * leading part of `qwen38-...`, and two tokens are required so a bare family name such as `qwen38`
 * does not hide a genuinely different model.
 */
function responseLeadsId(selectedId: string, response: string): boolean {
	const lead = modelTokens(response);
	const id = modelTokens(selectedId);
	return lead.length >= 2 && lead.length < id.length && lead.every((token, index) => token === id[index]);
}

/** True when a reported response model appears to be a decorated or truncated-suffix form of the selected model. */
export function modelsResemble(selectedModel?: string, responseModel?: string): boolean {
	if (!selectedModel || !responseModel) return false;
	const selectedName = selectedModel.split(/[\\/]/).at(-1) ?? "";
	const responseName = responseModel.split(/[\\/]/).at(-1) ?? "";
	const selectedTokens = selectedName.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
	const normalizedResponse = responseModel.toLowerCase();
	if (selectedTokens.length > 0 && selectedTokens.every((token) => normalizedResponse.includes(token))) {
		return true;
	}
	return responseLeadsId(selectedName, responseName);
}
