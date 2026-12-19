import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { colors } from "@iznite-sensory/theme";

export default function RootLayout() {
  return (
    <>
      <StatusBar style="light" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: colors.surface },
          headerTintColor: colors.text,
          contentStyle: { backgroundColor: colors.background },
        }}
      />
    </>
  );
}
