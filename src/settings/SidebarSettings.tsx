import { DashboardsSettings } from "./DashboardsSettings";
import { SpacesSettings } from "./SpacesSettings";

export function SidebarSettings() {
  return (
    <>
      <header>
        <h2 id="sidebar-title">Sidebar</h2>
      </header>
      <DashboardsSettings />
      <SpacesSettings />
    </>
  );
}
