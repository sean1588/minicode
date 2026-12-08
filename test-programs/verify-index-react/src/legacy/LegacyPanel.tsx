import React from "react";

import { UserCard } from "../components/UserCard";

/** Pre-hooks class component, rendered with createElement instead of JSX. */
export class LegacyPanel extends React.Component {
  render() {
    return React.createElement(UserCard, {
      user: { id: "legacy", name: "Legacy user", avatarUrl: "/legacy.png" },
    });
  }
}
