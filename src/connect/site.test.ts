import { describe, expect, it } from "vitest";
import { buildSiteUrl, convertSite, extractSubdomain } from "./site";

describe("extractSubdomain", () => {
  it("extracts bare subdomains and trims spaces", () => {
    expect(extractSubdomain("halden")).toBe("halden");
    expect(extractSubdomain("  Halden  ")).toBe("halden");
    expect(extractSubdomain("my-company")).toBe("my-company");
  });

  it("reduces hosts and URLs ending in .atlassian.net", () => {
    expect(extractSubdomain("Acme.atlassian.net")).toBe("acme");
    expect(extractSubdomain("https://Acme.atlassian.net/")).toBe("acme");
    expect(extractSubdomain("http://acme.atlassian.net")).toBe("acme");
    expect(extractSubdomain("https://Acme.atlassian.net/jira/your-work")).toBe("acme");
    expect(extractSubdomain("  https://Acme.atlassian.net/jira?x=1#top  ")).toBe("acme");
    expect(extractSubdomain("halden.atlassian.net/")).toBe("halden");
    expect(extractSubdomain("halden.atlassian.net:443")).toBe("halden");
  });

  it("keeps only letters, digits and hyphens", () => {
    expect(extractSubdomain("My Site!")).toBe("mysite");
    expect(extractSubdomain("https://jira.example.com")).toBe("jiraexamplecom");
    expect(extractSubdomain("atlassian.net")).toBe("");
    expect(extractSubdomain("   ")).toBe("");
  });
});

describe("buildSiteUrl", () => {
  it("builds the Atlassian URL from the subdomain mode", () => {
    expect(buildSiteUrl("atlassian", "halden")).toBe("https://halden.atlassian.net");
    expect(buildSiteUrl("atlassian", "https://Acme.atlassian.net/jira")).toBe(
      "https://acme.atlassian.net",
    );
    expect(buildSiteUrl("atlassian", "  ")).toBe("");
  });

  it("sends the custom URL trimmed as typed", () => {
    expect(buildSiteUrl("custom", "  https://jira.example.com/  ")).toBe(
      "https://jira.example.com/",
    );
    expect(buildSiteUrl("custom", "   ")).toBe("");
  });
});

describe("convertSite", () => {
  it("turns a subdomain into a full URL when switching to Custom URL", () => {
    expect(convertSite("halden", "custom")).toBe("https://halden.atlassian.net");
    expect(convertSite("  ", "custom")).toBe("");
  });

  it("extracts the subdomain from an Atlassian URL when switching back", () => {
    expect(convertSite("https://Acme.atlassian.net/jira", "atlassian")).toBe("acme");
    expect(convertSite("https://jira.example.com", "atlassian")).toBe("");
  });
});
