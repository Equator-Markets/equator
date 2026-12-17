import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider, createConfig, http } from "wagmi";
import { RainbowKitProvider, connectorsForWallets, darkTheme } from "@rainbow-me/rainbowkit";
import {
  coinbaseWallet,
  injectedWallet,
  metaMaskWallet,
  okxWallet,
  phantomWallet,
  rabbyWallet,
  rainbowWallet,
  walletConnectWallet,
} from "@rainbow-me/rainbowkit/wallets";
import "@rainbow-me/rainbowkit/styles.css";
import { RPC_URL, elysium } from "./config";
import App from "./App";
import "./styles.css";

// Reown (WalletConnect) project ID: public, used for the QR / mobile-wallet connection.
const projectId = (import.meta.env.VITE_WC_PROJECT_ID as string | undefined) || "b31a04a1c0581a21bd4ce33aa9f6ac88";

const connectors = connectorsForWallets(
  [
    { groupName: "Popular", wallets: [metaMaskWallet, rabbyWallet, coinbaseWallet, phantomWallet, okxWallet] },
    { groupName: "More", wallets: [walletConnectWallet, rainbowWallet, injectedWallet] },
  ],
  { appName: "Equator", projectId, appUrl: "https://app.equator.markets", appIcon: "https://app.equator.markets/favicon.svg" }
);

const config = createConfig({
  chains: [elysium],
  connectors,
  transports: { [elysium.id]: http(RPC_URL, { batch: true }) },
});
const qc = new QueryClient();

const theme = darkTheme({ accentColor: "#E6D38A", accentColorForeground: "#1B2126", borderRadius: "medium", overlayBlur: "small" });
theme.colors.modalBackground = "#20272D";
theme.colors.modalBorder = "#2C353D";
theme.colors.modalText = "#EEF0EE";
theme.colors.modalTextSecondary = "#9AA6AD";
theme.colors.actionButtonSecondaryBackground = "#262E35";
theme.colors.generalBorder = "#2C353D";
theme.colors.menuItemBackground = "#262E35";
theme.colors.connectButtonBackground = "#262E35";
theme.fonts.body = "'Hanken Grotesk', system-ui, sans-serif";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <WagmiProvider config={config}>
      <QueryClientProvider client={qc}>
        <RainbowKitProvider theme={theme} initialChain={elysium} modalSize="compact" appInfo={{ appName: "Equator" }}>
          <App />
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  </React.StrictMode>
);
