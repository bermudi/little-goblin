const INLINE_IMAGE = /^image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/;

export function isInlineImage(mediaType: string): boolean {
	return INLINE_IMAGE.test(mediaType);
}
