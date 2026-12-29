import React from 'react';
import { Stack, Redirect, usePathname, useGlobalSearchParams } from 'expo-router';
import { View, ActivityIndicator, StyleSheet, Platform } from 'react-native';
import { useAuth } from '../../context/AuthContext';
import roleWorkspace from '../../services/roleWorkspace.cjs';

/**
 * =========================================================
 * HELPERS
 * =========================================================
 */

/**
 * =========================================================
 * PROFILE SUB-ROUTES LAYOUT
 * =========================================================
 * Ce layout gère toutes les sous-pages du compte client :
 * - /profile
 * - /profile/info
 * - /profile/address
 * - /profile/payment
 * - /profile/help
 *
 * IMPORTANT :
 * - réservé au bloc client
 * - restaurant / livreur / admin interdits
 * - navigation stable et isolée
 */

export default function ProfileLayout() {
  const auth = useAuth() || {};
  const pathname = usePathname();
  const params = useGlobalSearchParams();
  // The profile parent guards before its child renders. Keep only this fixed
  // Hosted card return intent; do not accept arbitrary routes or query arrays.
  const webCardReturn = Platform.OS === 'web' && pathname === '/profile/payment' &&
    ['success', 'cancel'].includes(params?.cardSetup) ? params.cardSetup : null;

  const loading = Boolean(auth.loading);
  const isAuthenticated = Boolean(auth.isAuthenticated);

  if (loading) {
    return (
      <View style={styles.loader}>
        <ActivityIndicator size="large" color="#EAB02F" />
      </View>
    );
  }

  if (!isAuthenticated) {
    return <Redirect href={webCardReturn
      ? { pathname: '/auth/login', params: { role: 'client', intent: 'saved-card-return', cardSetup: webCardReturn } }
      : '/auth/role'} />;
  }

  const roleRedirect = roleWorkspace.accountRedirect(auth,{guestAllowed:false});

  if (roleRedirect) {
    return <Redirect href={roleRedirect} />;
  }

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        animation: 'slide_from_right',
        contentStyle: styles.scene,
      }}
    >
      <Stack.Screen name="index" />
      <Stack.Screen name="info" />
      <Stack.Screen name="address" />
      <Stack.Screen name="payment" />
      <Stack.Screen name="help" />
      <Stack.Screen name="referral" />
    </Stack>
  );
}

const styles = StyleSheet.create({
  loader: {
    flex: 1,
    backgroundColor: '#F2ECE0',
    justifyContent: 'center',
    alignItems: 'center',
  },

  scene: {
    backgroundColor: '#F2ECE0',
  },
});