import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { commands } from "../bindings";
import { ConnectScreen } from "./ConnectScreen";

vi.mock("../bindings", () => ({
  commands: { connectJira: vi.fn() },
  events: { syncStatus: { listen: vi.fn() }, cacheChanged: { listen: vi.fn() } },
}));

const connectJira = vi.mocked(commands.connectJira);

afterEach(() => {
  connectJira.mockReset();
});

function fill() {
  fireEvent.change(screen.getByLabelText("Site"), { target: { value: "https://halden.atlassian.net/" } });
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "sam@halden.example" } });
  fireEvent.change(screen.getByLabelText("API token"), { target: { value: "token-123" } });
}

describe("ConnectScreen", () => {
  it("renders the card, fields, hint and a permanent empty error line", () => {
    const { container } = render(<ConnectScreen onConnected={() => {}} />);
    expect(screen.getByRole("heading", { name: "Connect Jira" })).toBeTruthy();
    expect(container.querySelector(".connect-drag")?.getAttribute("data-tauri-drag-region")).not.toBeNull();
    expect(screen.getByLabelText("Site").getAttribute("placeholder")).toBe("your-company");
    expect(screen.getByLabelText("API token").getAttribute("type")).toBe("password");
    expect(screen.getByText("id.atlassian.com › Security › API tokens")).toBeTruthy();
    const errorLine = container.querySelector(".connect-error");
    expect(errorLine).not.toBeNull();
    expect(errorLine?.textContent).toBe("");
  });

  it("turns off autocorrect, autocapitalise and spellcheck on text fields", () => {
    const { container } = render(<ConnectScreen onConnected={() => {}} />);
    const site = screen.getByLabelText("Site");
    const email = screen.getByLabelText("Email");
    const token = screen.getByLabelText("API token");
    for (const field of [site, email, token]) {
      expect(field.getAttribute("autocapitalize")).toBe("off");
      expect(field.getAttribute("autocorrect")).toBe("off");
      expect(field.getAttribute("spellcheck")).toBe("false");
      expect(field.getAttribute("autocomplete")).toBeTruthy();
    }
    expect(site.getAttribute("autocomplete")).toBe("off");
    expect(email.getAttribute("autocomplete")).toBe("username");
    expect(email.getAttribute("type")).toBe("email");
    expect(token.getAttribute("autocomplete")).toBe("off");
    expect(site.getAttribute("inputmode")).toBeNull();
    expect(container.querySelector("select")?.getAttribute("aria-label")).toBe("Site domain");
  });

  it("reduces a pasted Atlassian URL to the subdomain as it is typed", () => {
    render(<ConnectScreen onConnected={() => {}} />);
    const site = screen.getByLabelText("Site") as HTMLInputElement;
    fireEvent.change(site, { target: { value: "https://Acme.atlassian.net/jira/your-work" } });
    expect(site.value).toBe("acme");
    fireEvent.change(site, { target: { value: "My Site!" } });
    expect(site.value).toBe("mysite");
  });

  it("converts between subdomain and Custom URL modes", async () => {
    connectJira.mockResolvedValue({
      status: "ok",
      data: {
        site: "https://jira.example.com/",
        email: "sam@halden.example",
        accountId: "acct",
        displayName: "Sam",
      },
    });
    render(<ConnectScreen onConnected={() => {}} />);
    const site = screen.getByLabelText("Site") as HTMLInputElement;
    const domain = screen.getByLabelText("Site domain") as HTMLSelectElement;
    expect(screen.getByRole("button", { name: /Connect/ }).hasAttribute("disabled")).toBe(true);

    fireEvent.change(site, { target: { value: "halden" } });
    expect(screen.getByRole("button", { name: /Connect/ }).hasAttribute("disabled")).toBe(false);
    fireEvent.change(domain, { target: { value: "custom" } });
    expect(site.value).toBe("https://halden.atlassian.net");
    expect(site.getAttribute("placeholder")).toBe("https://jira.example.com");
    expect(site.getAttribute("inputmode")).toBe("url");

    fireEvent.change(domain, { target: { value: "atlassian" } });
    expect(site.value).toBe("halden");

    fireEvent.change(domain, { target: { value: "custom" } });
    fireEvent.change(site, { target: { value: "  https://jira.example.com/  " } });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "sam@halden.example" } });
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "token-123" } });
    fireEvent.click(screen.getByRole("button", { name: /Connect/ }));
    expect(connectJira).toHaveBeenCalledWith(
      "https://jira.example.com/",
      "sam@halden.example",
      "token-123",
    );
  });

  it("submits with the button, shows a spinner and disables inputs", async () => {
    let resolve: (value: Awaited<ReturnType<typeof commands.connectJira>>) => void = () => {};
    connectJira.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const onConnected = vi.fn();
    const { container } = render(<ConnectScreen onConnected={onConnected} />);
    fill();
    fireEvent.click(screen.getByRole("button", { name: /Connect/ }));
    expect(connectJira).toHaveBeenCalledWith(
      "https://halden.atlassian.net",
      "sam@halden.example",
      "token-123",
    );
    expect(container.querySelector(".connect-submit .spin")).not.toBeNull();
    expect(screen.getByLabelText("Site").hasAttribute("disabled")).toBe(true);
    expect(screen.getByLabelText("Email").hasAttribute("disabled")).toBe(true);
    expect(screen.getByLabelText("API token").hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: /Connect/ }).hasAttribute("disabled")).toBe(true);

    await act(async () => {
      resolve({
        status: "ok",
        data: {
          site: "https://halden.atlassian.net/",
          email: "sam@halden.example",
          accountId: "acct",
          displayName: "Sam",
        },
      });
    });
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it("submits with Enter", async () => {
    connectJira.mockResolvedValue({
      status: "ok",
      data: {
        site: "https://halden.atlassian.net/",
        email: "sam@halden.example",
        accountId: "acct",
        displayName: "Sam",
      },
    });
    const onConnected = vi.fn();
    render(<ConnectScreen onConnected={onConnected} />);
    fill();
    fireEvent.keyDown(screen.getByLabelText("API token"), { key: "Enter" });
    await waitFor(() => expect(onConnected).toHaveBeenCalledTimes(1));
    expect(connectJira).toHaveBeenCalledTimes(1);
  });

  it("shows auth error copy in the tag and re-enables inputs", async () => {
    connectJira.mockResolvedValue({
      status: "error",
      error: { kind: "auth", message: "401" },
    });
    const onConnected = vi.fn();
    const { container } = render(<ConnectScreen onConnected={onConnected} />);
    fill();
    fireEvent.click(screen.getByRole("button", { name: /Connect/ }));
    await waitFor(() => expect(container.querySelector(".connect-error .tag.danger")).not.toBeNull());
    expect(container.querySelector(".connect-error .tag.danger")?.textContent).toBe(
      "Jira rejected the email or token",
    );
    expect(container.querySelector(".connect-submit .spin")).toBeNull();
    expect(screen.getByLabelText("Site").hasAttribute("disabled")).toBe(false);
    expect(container.querySelector(".connect-error")).not.toBeNull();
    expect(onConnected).not.toHaveBeenCalled();
  });
});
