import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Redirect, router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as WebBrowser from 'expo-web-browser';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../context/AuthContext';
import { API_ENDPOINTS } from '../../constants/api';
import { apiDelete, apiGet, apiPatch, apiPost } from '../../services/apiClient';
import { isAllowedPaymentUrl } from '../../services/inputGuards';
import { useSavedCardStripe } from '../../services/savedCardStripe';
import { buildStripeWalletOptions } from '../../services/stripeWalletOptions';
import { getCardSetupStatus, canAddSavedCard, getCardSetupErrorKind } from '../../services/cardSetupState';

const getRoleRedirect = (role) => {
  if (role === 'admin') return '/admin';
  return null;
};

const getStripeErrorMessage = (error, fallback) =>
  error?.localizedMessage || error?.message || fallback;

export default function ProfilePaymentScreen() {
  const { t } = useTranslation();
  const params = useLocalSearchParams();
  const fromSignup = params?.fromSignup === 'true';
  // Only the two fixed hints emitted by our Hosted Checkout return URLs.
  // Neither is a proof of payment method creation, account identity or authentication.
  const webCardReturn = Platform.OS === 'web' &&
    ['success', 'cancel'].includes(params?.cardSetup) ? params.cardSetup : null;
  const [returnNoticeDismissed, setReturnNoticeDismissed] = useState(false);
  const dismissReturnNotice = useCallback(() => {
    if (!webCardReturn) return;
    setReturnNoticeDismissed(true);
    router.setParams({ cardSetup: '' });
  }, [webCardReturn]);
  const auth = useAuth() || {};
  const token = auth.token || null;
  const role = auth.role || auth.user?.role || 'client';
  const {
    initPaymentSheet,
    presentPaymentSheet,
    getStripeReturnURL,
    stripeAvailable,
  } = useSavedCardStripe();

  const [cards, setCards] = useState([]);
  const [defaultPaymentMethod, setDefaultPaymentMethod] = useState(null);
  const [loadingCards, setLoadingCards] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [savingCard, setSavingCard] = useState(false);
  const [busyCardId, setBusyCardId] = useState(null);
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [cardSetupStatus, setCardSetupStatus] = useState('loading');
  // Retour de Stripe Checkout (web) : message affiché dès le premier rendu.
  const [errorMessage, setErrorMessage] = useState(() =>
    Platform.OS !== 'web' && params?.cardSetup === 'cancel' ? t('profile.payment.setupCancelled') : ''
  );
  const [successMessage, setSuccessMessage] = useState('');
  // Le paramètre de retour est une indication d'interface, pas une preuve de carte enregistrée.

  const finishSignup = useCallback(() => {
    if (role === 'restaurant' || role === 'livreur') {
      router.replace({
        pathname: '/auth/pending-approval',
        params: { role },
      });
      return;
    }
    router.replace('/(tabs)/explore');
  }, [role]);

  const loadCards = useCallback(async ({ showLoader = true } = {}) => {
    if (!token || (webCardReturn && role !== 'client')) {
      setCards([]);
      setDefaultPaymentMethod(null);
      setLoadingCards(false);
      setCardSetupStatus('unavailable');
      return;
    }

    if (showLoader) setLoadingCards(true);
    setCardSetupStatus('loading');
    setErrorMessage('');

    try {
      const result = await apiGet(API_ENDPOINTS.payments.cards, token);
      if (result?.success === false || !Array.isArray(result?.cards)) {
        throw new Error(result.message || t('profile.payment.loadError'));
      }

      setCards(result.cards);
      setDefaultPaymentMethod(result?.defaultPaymentMethod || null);
      setCardSetupStatus(getCardSetupStatus(result));
    } catch (error) {
      setCards([]);
      setDefaultPaymentMethod(null);
      setCardSetupStatus('unavailable');
      setErrorMessage(t('profile.payment.cardsUnavailableText'));
    } finally {
      setLoadingCards(false);
      setRefreshing(false);
    }
  }, [token, t, webCardReturn, role]);

  useFocusEffect(
    useCallback(() => {
      loadCards();
    }, [loadCards])
  );

  const refreshCards = useCallback(() => {
    setRefreshing(true);
    loadCards({ showLoader: false });
  }, [loadCards]);

  // Mobile : si le formulaire Stripe natif échoue (ex. Expo Go), on utilise la même page
  // sécurisée hébergée par Stripe que sur le web, ouverte dans le navigateur intégré.
  const addCardWithHostedPage = useCallback(async () => {
    const session = await apiPost(
      API_ENDPOINTS.payments.createCardSetupSession,
      { consentAccepted: true },
      token
    );
    if (!session?.url || !isAllowedPaymentUrl(session.url)) {
      throw new Error(session?.message || t('profile.payment.setupError'));
    }
    await WebBrowser.openBrowserAsync(session.url);
    await loadCards({ showLoader: false });
  }, [token, t, loadCards]);

  const handleAddCard = useCallback(async () => {
    if (!token || savingCard || !consentAccepted || !canAddSavedCard(cardSetupStatus)) return;

    if (Platform.OS === 'web') {
      dismissReturnNotice();
      // Web : page hébergée par Stripe (Checkout, mode setup). Aucun numéro de carte ici.
      setSavingCard(true);
      setErrorMessage('');
      setSuccessMessage('');
      try {
        const session = await apiPost(
          API_ENDPOINTS.payments.createCardSetupSession,
          {
            consentAccepted: true,
            returnUrl:
              typeof window !== 'undefined' ? window.location.origin : undefined,
          },
          token
        );
        if (!session?.url || !isAllowedPaymentUrl(session.url)) {
          throw new Error(session?.message || t('profile.payment.setupError'));
        }
        window.location.assign(session.url);
      } catch (error) {
        const kind = getCardSetupErrorKind(error);
        setErrorMessage(kind === 'unavailable' ? t('profile.payment.cardsUnavailableText')
          : kind === 'relink_required' ? t('profile.payment.cardRelinkText')
          : error?.message || t('profile.payment.saveErrorFallback'));
        if (kind !== 'other') setCardSetupStatus(kind);
        setSavingCard(false);
      }
      return;
    }

    if (
      !stripeAvailable ||
      typeof initPaymentSheet !== 'function' ||
      typeof presentPaymentSheet !== 'function'
    ) {
      setSavingCard(true);
      setErrorMessage('');
      try {
        await addCardWithHostedPage();
      } catch (error) {
        setErrorMessage(error?.message || t('profile.payment.saveErrorFallback'));
      } finally {
        setSavingCard(false);
      }
      return;
    }

    setSavingCard(true);
    setErrorMessage('');
    setSuccessMessage('');

    try {
      const setup = await apiPost(
        API_ENDPOINTS.payments.createCardSetupIntent,
        { consentAccepted: true },
        token
      );

      if (!setup?.clientSecret) {
        throw new Error(
          setup?.message || t('profile.payment.setupError')
        );
      }

      const initialized = await initPaymentSheet({
        merchantDisplayName: 'AFROEAT',
        setupIntentClientSecret: setup.clientSecret,
        returnURL: getStripeReturnURL(),
        ...buildStripeWalletOptions({
          merchantCountryCode: setup.merchantCountryCode,
          currency: 'EUR',
        }),
      });

      if (initialized?.error) {
        throw new Error(
          getStripeErrorMessage(
            initialized.error,
            t('profile.payment.stripeUnavailable')
          )
        );
      }

      const presented = await presentPaymentSheet();
      if (presented?.error?.code === 'Canceled') return;
      if (presented?.error) {
        throw new Error(
          getStripeErrorMessage(
            presented.error,
            t('profile.payment.saveErrorFallback')
          )
        );
      }

      setConsentAccepted(false);
      setSuccessMessage(t('profile.payment.cardSaved'));
      await loadCards({ showLoader: false });
    } catch (error) {
      const kind = getCardSetupErrorKind(error);
      if (kind !== 'other') {
        setCardSetupStatus(kind);
        setErrorMessage(t(kind === 'relink_required' ? 'profile.payment.cardRelinkText' : 'profile.payment.cardsUnavailableText'));
        return; // Refus métier : ne jamais retenter via une session Stripe différente.
      }
      // Le formulaire natif a échoué : repli sur la page sécurisée Stripe du navigateur.
      try {
        await addCardWithHostedPage();
      } catch (fallbackError) {
        setErrorMessage(
          fallbackError?.message || error?.message || t('profile.payment.saveErrorFallback')
        );
      }
    } finally {
      setSavingCard(false);
    }
  }, [
    addCardWithHostedPage,
    dismissReturnNotice,
    token,
    savingCard,
    consentAccepted,
    cardSetupStatus,
    initPaymentSheet,
    presentPaymentSheet,
    getStripeReturnURL,
    stripeAvailable,
    loadCards,
    t,
  ]);

  const handleSetDefault = useCallback(async (card) => {
    if (!token || !card?.id || busyCardId) return;

    dismissReturnNotice();
    setBusyCardId(card.id);
    setErrorMessage('');
    setSuccessMessage('');

    try {
      const result = await apiPatch(
        API_ENDPOINTS.payments.setDefaultCard(card.id),
        {},
        token
      );
      if (result?.success === false) {
        throw new Error(result.message || t('profile.payment.actionError'));
      }

      setDefaultPaymentMethod(card.id);
      setCards((current) =>
        current.map((item) => ({ ...item, isDefault: item.id === card.id }))
      );
      setSuccessMessage(t('profile.payment.defaultUpdated'));
    } catch (error) {
      setErrorMessage(error?.message || t('profile.payment.actionError'));
    } finally {
      setBusyCardId(null);
    }
  }, [token, busyCardId, t, dismissReturnNotice]);

  const handleRemoveCard = useCallback(async (card) => {
    if (!token || !card?.id || busyCardId) return;

    dismissReturnNotice();
    setBusyCardId(card.id);
    setErrorMessage('');
    setSuccessMessage('');

    try {
      const result = await apiDelete(
        API_ENDPOINTS.payments.removeCard(card.id),
        token
      );
      if (result?.success === false) {
        throw new Error(result.message || t('profile.payment.actionError'));
      }

      setCards((current) => current.filter((item) => item.id !== card.id));
      if (defaultPaymentMethod === card.id) setDefaultPaymentMethod(null);
      setSuccessMessage(t('profile.payment.cardRemoved'));
      await loadCards({ showLoader: false });
    } catch (error) {
      setErrorMessage(error?.message || t('profile.payment.actionError'));
    } finally {
      setBusyCardId(null);
    }
  }, [token, busyCardId, defaultPaymentMethod, loadCards, t, dismissReturnNotice]);

  const confirmRemoveCard = useCallback((card) => {
    const remove = () => handleRemoveCard(card);
    const buttons = [
      { text: t('profile.payment.cancelButton'), style: 'cancel' },
      {
        text: t('profile.payment.removeButton'),
        style: 'destructive',
        onPress: remove,
      },
    ];

    if (Platform.OS === 'web' && typeof globalThis.confirm === 'function') {
      if (globalThis.confirm(t('profile.payment.removeConfirmBody'))) remove();
      return;
    }

    Alert.alert(
      t('profile.payment.removeConfirmTitle'),
      t('profile.payment.removeConfirmBody'),
      buttons
    );
  }, [handleRemoveCard, t]);

  if (auth.loading) {
    return (
      <View style={styles.loader}>
        <StatusBar barStyle="dark-content" backgroundColor="#FBF6EC" />
        <ActivityIndicator size="large" color="#EAB02F" />
        <Text style={styles.loaderText}>{t('profile.payment.loaderText')}</Text>
      </View>
    );
  }

  if (!auth.isAuthenticated) {
    return <Redirect href={webCardReturn
      ? { pathname: '/auth/login', params: { role: 'client', intent: 'saved-card-return', cardSetup: webCardReturn } }
      : '/auth/role'} />;
  }
  if (webCardReturn && role !== 'client') {
    return <Redirect href={role === 'admin' ? '/admin' :
      ['restaurant', 'livreur'].includes(role) ? '/account/payouts' : '/auth/role'} />;
  }

  const roleRedirect = getRoleRedirect(role);
  if (roleRedirect) return <Redirect href={roleRedirect} />;

  return (
    <View style={styles.container}>
      <StatusBar barStyle="dark-content" backgroundColor="#FBF6EC" />
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.topActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('profile.payment.backAccessibilityLabel')}
            style={styles.backButton}
            onPress={() => {
              if (fromSignup) return finishSignup();
              if (router.canGoBack()) return router.back();
              return router.replace('/(tabs)/profile');
            }}
          >
            <Ionicons name="arrow-back" size={22} color="#0D1C11" />
          </Pressable>
          {fromSignup ? (
            <Pressable
              accessibilityRole="button"
              style={styles.skipSignupButton}
              onPress={finishSignup}
            >
              <Text style={styles.skipSignupText}>
                {t('profile.payment.signupSkipButton')}
              </Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.header}>
          <View style={styles.iconWrapper}>
            <Ionicons name="card-outline" size={32} color="#C8331A" />
          </View>
          <Text style={styles.title}>{t('profile.payment.title')}</Text>
          <Text style={styles.subtitle}>{t('profile.payment.subtitle')}</Text>
        </View>

        {stripeAvailable ? (
          <View style={styles.paymentOptionsInfo}>
            <Ionicons name="wallet-outline" size={20} color="#084424" />
            <View style={styles.paymentOptionsCopy}>
              <Text style={styles.paymentOptionsTitle}>
                {t('profile.payment.paymentOptionsTitle')}
              </Text>
              <Text style={styles.paymentOptionsText}>
                {t('profile.payment.paymentOptionsText')}
              </Text>
            </View>
          </View>
        ) : null}

        {role === 'restaurant' || role === 'livreur' ? (
          <View style={styles.partnerPayoutCard}>
            <View style={styles.partnerPayoutCopy}>
              <Text style={styles.partnerPayoutTitle}>
                {t('profile.payment.partnerPayoutTitle')}
              </Text>
              <Text style={styles.partnerPayoutText}>
                {t('profile.payment.partnerPayoutText')}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              style={styles.partnerPayoutButton}
              onPress={() => router.push('/account/payouts')}
            >
              <Ionicons name="wallet-outline" size={18} color="#FFFFFF" />
              <Text style={styles.partnerPayoutButtonText}>
                {t('payouts.profileLink')}
              </Text>
            </Pressable>
          </View>
        ) : null}

        <View style={styles.sectionHeading}>
          <Text style={styles.sectionTitle}>{t('profile.payment.savedCardsTitle')}</Text>
          {refreshing ? (
            <ActivityIndicator size="small" color="#C8331A" />
          ) : null}
        </View>

        {loadingCards ? (
          <View style={styles.loadingCard}>
            <ActivityIndicator size="small" color="#C8331A" />
            <Text style={styles.loadingText}>{t('profile.payment.loadingCards')}</Text>
          </View>
        ) : cards.length === 0 ? (
          <View style={styles.emptyCard}>
            <View style={styles.emptyIcon}>
              <Ionicons name="card-outline" size={24} color="#606D5D" />
            </View>
            <Text style={styles.emptyTitle}>{t(cardSetupStatus === 'unavailable'
              ? 'profile.payment.cardsUnavailableTitle' : cardSetupStatus === 'relink_required'
              ? 'profile.payment.cardRelinkTitle' : 'profile.payment.noPaymentMethod')}</Text>
            <Text style={styles.emptyText}>{t(cardSetupStatus === 'unavailable'
              ? 'profile.payment.cardsUnavailableText' : cardSetupStatus === 'relink_required'
              ? 'profile.payment.cardRelinkText' : 'profile.payment.emptyCardsText')}</Text>
          </View>
        ) : (
          <View style={styles.cardsList}>
            {cards.map((card) => {
              const isDefault = Boolean(
                card.isDefault || defaultPaymentMethod === card.id
              );
              const expiry = card.expMonth && card.expYear
                ? `${String(card.expMonth).padStart(2, '0')}/${String(card.expYear).slice(-2)}`
                : null;

              return (
                <View key={card.id} style={styles.savedCard}>
                  <View style={styles.cardTopRow}>
                    <View style={styles.methodIcon}>
                      <Ionicons name="card" size={23} color="#084424" />
                    </View>
                    <View style={styles.cardCopy}>
                      <Text style={styles.cardBrand}>
                        {card.walletType === 'apple_pay'
                          ? 'APPLE PAY'
                          : card.walletType === 'google_pay'
                            ? 'GOOGLE PAY'
                            : String(card.brand || 'card').toUpperCase()}
                      </Text>
                      <Text style={styles.cardNumber}>
                        {t('profile.payment.cardEndingIn', { last4: card.last4 || '••••' })}
                      </Text>
                      {expiry ? (
                        <Text style={styles.cardExpiry}>
                          {t('profile.payment.expirationMeta', { expiry })}
                        </Text>
                      ) : null}
                    </View>
                    {isDefault ? (
                      <View style={styles.defaultBadge}>
                        <Ionicons name="checkmark-circle" size={15} color="#084424" />
                        <Text style={styles.defaultBadgeText}>
                          {t('profile.payment.defaultLabel')}
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  <View style={styles.cardActions}>
                    {!isDefault ? (
                      <Pressable
                        accessibilityRole="button"
                        disabled={Boolean(busyCardId)}
                        style={styles.secondaryAction}
                        onPress={() => handleSetDefault(card)}
                      >
                        {busyCardId === card.id ? (
                          <ActivityIndicator size="small" color="#084424" />
                        ) : (
                          <Text style={styles.secondaryActionText}>
                            {t('profile.payment.setDefaultButton')}
                          </Text>
                        )}
                      </Pressable>
                    ) : <View />}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('profile.payment.removeAccessibilityLabel')}
                      disabled={Boolean(busyCardId)}
                      style={styles.removeAction}
                      onPress={() => confirmRemoveCard(card)}
                    >
                      <Ionicons name="trash-outline" size={16} color="#C8331A" />
                      <Text style={styles.removeActionText}>
                        {t('profile.payment.removeButton')}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              );
            })}
          </View>
        )}

        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: consentAccepted }}
          style={styles.consentRow}
          onPress={() => setConsentAccepted((current) => !current)}
        >
          <Ionicons
            name={consentAccepted ? 'checkbox' : 'square-outline'}
            size={22}
            color={consentAccepted ? '#084424' : '#606D5D'}
          />
          <Text style={styles.consentText}>{t('profile.payment.saveConsent')}</Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('profile.payment.addCardButton')}
          disabled={!consentAccepted || savingCard || Boolean(busyCardId) || !canAddSavedCard(cardSetupStatus)}
          style={[
            styles.addButton,
            (!consentAccepted || savingCard || Boolean(busyCardId) || !canAddSavedCard(cardSetupStatus)) && styles.addButtonDisabled,
          ]}
          onPress={handleAddCard}
        >
          {savingCard ? (
            <ActivityIndicator color="#FFFFFF" />
          ) : (
            <>
              <Ionicons name="add-circle-outline" size={21} color="#FFFFFF" />
              <Text style={styles.addButtonText}>{t('profile.payment.addCardButton')}</Text>
            </>
          )}
        </Pressable>

        {errorMessage ? (
          <View accessibilityRole="alert" style={styles.messageBoxError}>
            <Ionicons name="alert-circle-outline" size={19} color="#C8331A" />
            <Text style={styles.errorText}>{errorMessage}</Text>
          </View>
        ) : null}
        {webCardReturn && !returnNoticeDismissed ? (
          <View accessibilityRole="status" style={styles.notice}>
            <View style={styles.noticeCopy}>
              <Text style={styles.noticeText}>{t(webCardReturn === 'cancel'
                ? 'profile.payment.setupCancelled' : 'profile.payment.setupReturnStatus')}</Text>
              <Pressable accessibilityRole="button" onPress={dismissReturnNotice} style={styles.secondaryAction}>
                <Text style={styles.secondaryActionText}>{t('auth.validation.ok')}</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
        {Platform.OS !== 'web' && params?.cardSetup === 'success' && !successMessage && !loadingCards ? (
          <View accessibilityRole="status" style={styles.messageBoxSuccess}>
            <Text style={styles.successText}>{t('profile.payment.setupReturnStatus')}</Text>
          </View>
        ) : null}
        {successMessage ? (
          <View accessibilityRole="status" style={styles.messageBoxSuccess}>
            <Ionicons name="checkmark-circle-outline" size={19} color="#084424" />
            <Text style={styles.successText}>{successMessage}</Text>
          </View>
        ) : null}

        {fromSignup && successMessage ? (
          <Pressable
            accessibilityRole="button"
            style={styles.continueSignupButton}
            onPress={finishSignup}
          >
            <Text style={styles.continueSignupText}>
              {t('profile.payment.signupContinueButton')}
            </Text>
          </Pressable>
        ) : null}

        <View style={styles.notice}>
          <Ionicons name="lock-closed-outline" size={20} color="#084424" />
          <View style={styles.noticeCopy}>
            <Text style={styles.noticeTitle}>{t('profile.payment.stripeReadyTitle')}</Text>
            <Text style={styles.noticeText}>{t('profile.payment.stripeReadyText1')}</Text>
          </View>
        </View>

        <Pressable
          accessibilityRole="button"
          style={styles.refreshButton}
          onPress={refreshCards}
          disabled={refreshing || loadingCards}
        >
          <Ionicons name="refresh-outline" size={16} color="#606D5D" />
          <Text style={styles.refreshText}>{t('profile.payment.refreshButton')}</Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#FBF6EC' },
  content: { padding: 20, paddingTop: 54, paddingBottom: 40 },
  loader: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FBF6EC',
  },
  loaderText: { marginTop: 14, color: '#606D5D', fontSize: 14 },
  backButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#F3E7CA',
  },
  topActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  skipSignupButton: {
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderRadius: 14,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#F3E7CA',
  },
  skipSignupText: { color: '#606D5D', fontWeight: '800', fontSize: 13 },
  header: { alignItems: 'center', marginTop: 28, marginBottom: 26 },
  iconWrapper: {
    width: 68,
    height: 68,
    borderRadius: 22,
    backgroundColor: '#F3E7CA',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  title: { color: '#0D1C11', fontSize: 28, fontWeight: '900' },
  subtitle: {
    color: '#606D5D',
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
    marginTop: 8,
    maxWidth: 360,
  },
  paymentOptionsInfo: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 11,
    padding: 15,
    marginBottom: 22,
    backgroundColor: '#F2ECE0',
    borderRadius: 17,
    borderWidth: 1,
    borderColor: '#E3F0E8',
  },
  paymentOptionsCopy: { flex: 1 },
  paymentOptionsTitle: { color: '#084424', fontWeight: '900', fontSize: 14 },
  paymentOptionsText: {
    color: '#606D5D',
    fontSize: 12,
    lineHeight: 18,
    marginTop: 4,
  },
  partnerPayoutCard: {
    padding: 16,
    marginTop: -8,
    marginBottom: 22,
    borderRadius: 18,
    backgroundColor: '#F2ECE0',
    borderWidth: 1,
    borderColor: '#E3F0E8',
  },
  partnerPayoutCopy: { marginBottom: 12 },
  partnerPayoutTitle: { color: '#084424', fontSize: 15, fontWeight: '900' },
  partnerPayoutText: { color: '#606D5D', fontSize: 12, lineHeight: 18, marginTop: 5 },
  partnerPayoutButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    padding: 12,
    borderRadius: 12,
    backgroundColor: '#084424',
  },
  partnerPayoutButtonText: { color: '#FFFFFF', fontWeight: '800', fontSize: 13 },
  continueSignupButton: {
    alignItems: 'center',
    padding: 14,
    borderRadius: 14,
    backgroundColor: '#084424',
    marginTop: 12,
  },
  continueSignupText: { color: '#FFFFFF', fontSize: 14, fontWeight: '900' },
  sectionHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  sectionTitle: { color: '#0D1C11', fontSize: 17, fontWeight: '900' },
  loadingCard: {
    minHeight: 78,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#F2ECE0',
  },
  loadingText: { color: '#606D5D', fontSize: 13 },
  emptyCard: {
    alignItems: 'center',
    padding: 22,
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#F2ECE0',
  },
  emptyIcon: {
    width: 48,
    height: 48,
    borderRadius: 16,
    backgroundColor: '#F2ECE0',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 10,
  },
  emptyTitle: { color: '#0D1C11', fontSize: 15, fontWeight: '800', textAlign: 'center' },
  emptyText: { color: '#606D5D', fontSize: 13, lineHeight: 19, textAlign: 'center', marginTop: 6 },
  cardsList: { gap: 12 },
  savedCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: '#F2ECE0',
  },
  cardTopRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  methodIcon: {
    width: 46,
    height: 46,
    borderRadius: 15,
    backgroundColor: '#F2ECE0',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardCopy: { flex: 1 },
  cardBrand: { color: '#606D5D', fontSize: 11, fontWeight: '800', letterSpacing: 0.6 },
  cardNumber: { color: '#0D1C11', fontSize: 16, fontWeight: '900', marginTop: 3 },
  cardExpiry: { color: '#606D5D', fontSize: 12, marginTop: 4 },
  defaultBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    alignSelf: 'flex-start',
    backgroundColor: '#F2ECE0',
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  defaultBadgeText: { color: '#084424', fontSize: 11, fontWeight: '800' },
  cardActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderTopWidth: 1,
    borderTopColor: '#F2ECE0',
    marginTop: 14,
    paddingTop: 11,
  },
  secondaryAction: { minHeight: 34, justifyContent: 'center', paddingHorizontal: 2 },
  secondaryActionText: { color: '#084424', fontSize: 13, fontWeight: '800' },
  removeAction: { flexDirection: 'row', alignItems: 'center', gap: 5, padding: 5 },
  removeActionText: { color: '#C8331A', fontSize: 13, fontWeight: '700' },
  consentRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    marginTop: 20,
    paddingVertical: 4,
  },
  consentText: { flex: 1, color: '#606D5D', fontSize: 13, lineHeight: 19 },
  addButton: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 9,
    backgroundColor: '#084424',
    borderRadius: 15,
    marginTop: 12,
  },
  addButtonDisabled: { opacity: 0.48 },
  addButtonText: { color: '#FFFFFF', fontSize: 15, fontWeight: '900' },
  messageBoxError: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 9,
    backgroundColor: '#F8E1DD',
    borderRadius: 13,
    padding: 12,
    marginTop: 12,
  },
  errorText: { flex: 1, color: '#C8331A', fontSize: 13, lineHeight: 19 },
  messageBoxSuccess: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    backgroundColor: '#F2ECE0',
    borderRadius: 13,
    padding: 12,
    marginTop: 12,
  },
  successText: { flex: 1, color: '#084424', fontSize: 13, lineHeight: 19, fontWeight: '700' },
  notice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    backgroundColor: '#F2ECE0',
    borderColor: '#E3F0E8',
    borderWidth: 1,
    borderRadius: 18,
    padding: 16,
    marginTop: 16,
  },
  noticeCopy: { flex: 1 },
  noticeTitle: { color: '#084424', fontSize: 14, fontWeight: '900', marginBottom: 6 },
  noticeText: { color: '#084424', fontSize: 13, lineHeight: 19 },
  refreshButton: {
    flexDirection: 'row',
    alignSelf: 'center',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 12,
    marginTop: 6,
  },
  refreshText: { color: '#606D5D', fontSize: 12, fontWeight: '700' },
});
