/** Source categories. `filings` is SEC EDGAR filings. */
export type Category =
  | "business"
  | "entertainment"
  | "general"
  | "health"
  | "science"
  | "sports"
  | "technology"
  | "filings";

/** Where `q` looks. */
export type SearchField = "title" | "description" | "content";

/** `published_at` (newest first, the default) or `relevance` (needs `q`). */
export type Sort = "published_at" | "relevance";

/** The source of an article. */
export interface ArticleSource {
  /** Source id, e.g. `sec-edgar`. Use it in `sources`. */
  id: string;
  name: string;
}

/** An article or a filing. Streams carry the same object. */
export interface Article {
  source: ArticleSource;
  /** The author, or for filings the company or the reporting person. */
  author: string | null;
  title: string;
  /** Summary from the publisher. */
  description: string | null;
  /** Link to the original article. Show it wherever you display the item. */
  url: string;
  image_url: string | null;
  /** UTC, ISO 8601, e.g. `2026-11-27T22:27:09Z`. */
  published_at: string;
  /** An excerpt: up to the first 200 characters, then "…". */
  content: string | null;
}

/** A source you can query. */
export interface Source {
  id: string;
  name: string;
  description: string;
  url: string;
  category: Category | null;
  language: string | null;
  country: string | null;
}

export interface PageMeta {
  /** Matching articles, counted up to 10,000. */
  total: number;
  page: number;
  per_page: number;
}

/** A page of results. */
export interface Page<T> {
  data: T[];
  meta: PageMeta;
}

/** The sources list. It isn't paged, so there's no `meta`. */
export interface SourceList {
  data: Source[];
}

/** A list parameter: an array, or a comma-separated string. */
export type ListParam<T extends string = string> = T | readonly T[];

/** A time parameter: a Date, or an ISO 8601 date or time string. */
export type TimeParam = Date | string;

/** Filters shared by search, headlines, filings and streams. */
export interface FilterParams {
  /** Keywords with the search syntax ("exact phrase", AND, OR, NOT, -word, parentheses). Up to 500 characters. */
  q?: string;
  /** Where `q` looks. Default: title, description and content. */
  search_in?: ListParam<SearchField>;
  /** Source ids, up to 20. */
  sources?: ListParam;
  /** Domains, up to 20. Subdomains match. */
  domains?: ListParam;
  /** Domains to leave out, up to 20. */
  exclude_domains?: ListParam;
  /** 2-letter ISO 639-1 code, e.g. `en`. */
  language?: string;
  /** 2-letter ISO 3166-1 code of the source, e.g. `us`. */
  country?: string;
}

export interface PagingParams {
  /** Page number, from 1. `page × per_page` can't pass 10,000. */
  page?: number;
  /** 1 up to your plan's maximum (Free 20, Starter 50, Pro 100). */
  per_page?: number;
}

export interface TimeRangeParams {
  /** Oldest article. A Date is sent as UTC ISO 8601. */
  from?: TimeParam;
  /** Newest article. A date on its own includes that whole day. */
  to?: TimeParam;
  sort?: Sort;
}

/** Parameters for `GET /v1/news`. */
export interface NewsParams extends FilterParams, PagingParams, TimeRangeParams {
  category?: Category;
}

/** Parameters for `GET /v1/news/headlines` (last 48 hours; `per_page` defaults to 20). */
export interface HeadlinesParams extends FilterParams, PagingParams {
  category?: Category;
}

/** Parameters for `GET /v1/news/filings`: as for news, except `category`. */
export interface FilingsParams extends FilterParams, PagingParams, TimeRangeParams {}

/** Parameters for `GET /v1/news/sources`. */
export interface SourcesParams {
  category?: Category;
  country?: string;
  language?: string;
}

/** Parameters for the live stream: the filters only (no time range or paging). */
export interface StreamParams extends FilterParams {
  category?: Category;
}

/** `{code, message}` carried by `gap` and `close` stream events and by error bodies. */
export interface ErrorDetail {
  code: string;
  message: string;
}

/** An `article` event from the live stream. */
export interface StreamEvent {
  /** The event id. Pass it as `lastEventId` to resume after it. */
  id: string;
  article: Article;
}

/** An article as sent in a webhook message (no `content`). */
export type WebhookArticle = Omit<Article, "content">;

/** The JSON body of a webhook sent to your own endpoint. */
export interface WebhookMessage {
  type: "news.published" | "webhook.test";
  timestamp: string;
  data: {
    webhook: { id: string; name: string };
    articles: WebhookArticle[];
    /** Matching articles since the last message that aren't in this one. */
    more: number;
  };
}
