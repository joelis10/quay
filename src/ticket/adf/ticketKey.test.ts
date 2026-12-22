import { describe, expect, it } from "vitest";
import { ticketKeyFromUrl } from "./ticketKey";

const SITE = "https://example.atlassian.net";

describe("ticketKeyFromUrl", () => {
  it("recognises browse links, ignoring query, hash and case", () => {
    expect(ticketKeyFromUrl(`${SITE}/browse/HAL-100`, SITE)).toBe("HAL-100");
    expect(ticketKeyFromUrl(`${SITE}/browse/hal-100?focusedCommentId=12#comment-3`, SITE)).toBe(
      "HAL-100",
    );
    expect(ticketKeyFromUrl(`${SITE}/browse/HAL_2-7/`, SITE)).toBe("HAL_2-7");
  });

  it("compares the host case-insensitively and requires https", () => {
    expect(
      ticketKeyFromUrl(
        "https://EXAMPLE.atlassian.net/browse/HAL-100",
        "https://example.atlassian.net",
      ),
    ).toBe("HAL-100");
    expect(ticketKeyFromUrl("http://example.atlassian.net/browse/HAL-100", SITE)).toBeNull();
    expect(ticketKeyFromUrl(`${SITE}/browse/HAL-100`, "http://example.atlassian.net")).toBeNull();
  });

  it("recognises Jira service desk, software and customer portal links", () => {
    expect(
      ticketKeyFromUrl(`${SITE}/jira/servicedesk/projects/HAL/queues/custom/1/HAL-100`, SITE),
    ).toBe("HAL-100");
    expect(ticketKeyFromUrl(`${SITE}/jira/software/projects/HAL/issues/BRT-1039`, SITE)).toBe(
      "BRT-1039",
    );
    expect(
      ticketKeyFromUrl(`${SITE}/jira/software/c/projects/HAL/boards/1/issues/HAL-2`, SITE),
    ).toBe("HAL-2");
    expect(ticketKeyFromUrl(`${SITE}/servicedesk/customer/portal/4/OKA-74`, SITE)).toBe("OKA-74");
  });

  it("recognises selectedIssue on any path", () => {
    expect(
      ticketKeyFromUrl(
        `${SITE}/jira/software/projects/HAL/boards/1?filter=1&selectedIssue=hal-100`,
        SITE,
      ),
    ).toBe("HAL-100");
    expect(ticketKeyFromUrl(`${SITE}/anything?selectedIssue:bad=1`, SITE)).toBeNull();
  });

  it("rejects other sites, malformed input and non-ticket paths", () => {
    expect(ticketKeyFromUrl("https://other.atlassian.net/browse/HAL-100", SITE)).toBeNull();
    expect(ticketKeyFromUrl(`${SITE}/wiki/spaces/HAL/pages/1`, SITE)).toBeNull();
    expect(ticketKeyFromUrl(`${SITE}/browse/HAL-100/comments`, SITE)).toBeNull();
    expect(ticketKeyFromUrl(`${SITE}/browse/A-1`, SITE)).toBeNull();
    expect(ticketKeyFromUrl(`${SITE}/browse/`, SITE)).toBeNull();
    expect(ticketKeyFromUrl(`${SITE}/?selectedIssue=not-a-key`, SITE)).toBeNull();
    expect(ticketKeyFromUrl(`${SITE}/browse/HAL-100`)).toBeNull();
    expect(ticketKeyFromUrl("not a url", SITE)).toBeNull();
    expect(ticketKeyFromUrl("", SITE)).toBeNull();
  });
});
