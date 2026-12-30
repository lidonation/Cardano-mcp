import { describe, it, expect, vi, afterEach } from "vitest";
import { koiosAll } from "../src/lib/koios.js";

function mockPages(...pageSizes: number[]) {
  const fetchMock = vi.fn();
  for (const size of pageSizes) {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(Array(size).fill({ id: 1 }))));
  }
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("koiosAll", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps fetching until a page is not full", async () => {
    const fetchMock = mockPages(1000, 1000, 5);

    const rows = await koiosAll("/drep_list");

    expect(rows).toHaveLength(2005);
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).search)).toEqual([
      "?offset=0",
      "?offset=1000",
      "?offset=2000",
    ]);
  });

  it("keeps the query string and the POST body on every page", async () => {
    const fetchMock = mockPages(1000, 0);

    await koiosAll("/drep_delegators?order=epoch_no.desc", { _drep_id: "drep1a" });

    expect(fetchMock.mock.calls.map(([url]) => new URL(url).search)).toEqual([
      "?order=epoch_no.desc&offset=0",
      "?order=epoch_no.desc&offset=1000",
    ]);
    for (const [, options] of fetchMock.mock.calls) {
      expect(options).toMatchObject({ method: "POST", body: '{"_drep_id":"drep1a"}' });
    }
  });
});
