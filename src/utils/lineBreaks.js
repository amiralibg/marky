/** A file that ends every line with CRLF, and so keeps doing it when edited. */
export const usesCrlf = (text) => text.includes("\r\n") && !/(?:^|[^\r])\n/.test(text);
