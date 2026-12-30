/**
 * External dependencies
 */
import { __ } from '@wordpress/i18n';

/**
 * Internal dependencies
 */
import { debounce, getWcAjaxUrl, supportedLogos, getCardLogo } from './_utils';

const hostedSessions = {
	pluginPrefix: null,
	sessionId: null,
	sessionIdAttempt: null,
	$ccFieldset: null,
	$wcForm: null,
	selectedTokenId: false,
	dirtyFields: {},
	runningCheck: null,
	waitingForCheck: [],

	init() {
		if ( ! core_gateway_params || ! core_gateway_params.pluginPrefix ) {
			return;
		}
		hostedSessions.pluginPrefix = core_gateway_params.pluginPrefix;
		hostedSessions.$eventProxy ||= jQuery( '<div>' ); // hacky jQuery event proxy, not attached to DOM, so it won't bubble up to document

		if ( ! window.PaymentSession ) {
			hostedSessions.reInit();
			return;
		}

		hostedSessions.initWcForm();
		hostedSessions.initElements();
		jQuery( document.body ).on(
			'updated_checkout',
			hostedSessions.initElements
		);

		if ( hostedSessions.sessionId ) {
			hostedSessions.unblockForm();
		}
	},

	reInit() {
		setTimeout( () => {
			hostedSessions.init();
		}, 200 );
	},

	initElements() {
		const threeDsForm = jQuery(
			`#${ hostedSessions.pluginPrefix }_3ds_form`
		);

		if ( threeDsForm.length ) {
			const data = threeDsForm.data( '3ds-data' );

			if ( Object.keys( data ).length && data.action ) {
				hostedSessions.process3DsAuthenticationRedirect( data );
				return;
			}
		}

		// Re-read the session the page was just rendered with. WooCommerce
		// re-renders the payment box on update_checkout, and the server may
		// have rotated the hosted session (a changed cart gets a new one). The
		// cached id would then configure PaymentSession against the old
		// session and old field ids ("Field [Card Number] not found"), while
		// the attempt below is re-read, and the form never initializes.
		// Keep the cached id when the page renders none (block checkout with a
		// saved card selected has no card fields, and still needs the session
		// for the saved-card DCC quote).
		const renderedSessionId = jQuery(
			`#${ core_gateway_params.pluginPrefix }_session_id`
		).val();
		if ( renderedSessionId ) {
			hostedSessions.sessionId = renderedSessionId;
		} else {
			hostedSessions.getSessionId();
		}
		if ( ! hostedSessions.sessionId ) {
			return;
		}

		hostedSessions.sessionIdAttempt = jQuery(
			`#${ core_gateway_params.pluginPrefix }_session_attempt`
		).val();

		if ( ! hostedSessions.sessionIdAttempt ) {
			hostedSessions.sessionIdAttempt = new Date().getTime();
		}

		hostedSessions.$ccFieldset = jQuery(
			`.${ hostedSessions.pluginPrefix }-payment-form`
		);

		if ( ! hostedSessions.$ccFieldset ) {
			return;
		}

		hostedSessions.initHostedSession();
	},

	initWcForm() {
		jQuery( document.body ).on(
			'checkout_error',
			hostedSessions.unblockForm
		);
		// A saved card is paid with its own session, whose id is in the form when the payment fails.
		// Put back the id of the card fields, or the next read of it would leave them on the wrong session.
		jQuery( document.body ).on( 'checkout_error', () => {
			if ( hostedSessions.sessionId ) {
				hostedSessions.setSessionId( hostedSessions.sessionId );
			}
		} );
		jQuery( document.body ).on(
			'update_checkout',
			hostedSessions.unblockForm
		);
		// Going back to the page, the browser selects the payer's card again without a change event.
		jQuery( window ).on( 'pageshow', () => {
			if (
				hostedSessions.isWooBlocks() ||
				! hostedSessions.isPaymentMethodSelected()
			) {
				return;
			}
			// WooCommerce set the page up for the default payment method and card: this one's box may be
			// closed, and the fields of a new card hidden.
			const savedToken = hostedSessions.isSavedToken();
			const needsSetup =
				savedToken !== hostedSessions.selectedTokenId ||
				( ! savedToken && hostedSessions.$ccFieldset.is( ':hidden' ) );
			if (
				jQuery(
					`.payment_box.payment_method_${ hostedSessions.pluginPrefix }`
				).is( ':hidden' )
			) {
				jQuery(
					`#payment_method_${ hostedSessions.pluginPrefix }`
				).trigger( 'click' );
			}
			if ( ! needsSetup ) {
				return;
			}
			const $card = jQuery(
				`input[name="wc-${ hostedSessions.pluginPrefix }-payment-token"]:checked`
			);
			if ( $card.length ) {
				// WooCommerce shows or hides the fields on this event, and initHostedSession() runs on it.
				$card.trigger( 'change' );
			} else {
				hostedSessions.initHostedSession();
			}
		} );

		const $checkout_form = jQuery(
			'form.woocommerce-checkout, form.wc-block-checkout__form'
		);

		if ( $checkout_form.length ) {
			hostedSessions.$wcForm = $checkout_form;
			hostedSessions.$wcForm.on(
				'checkout_place_order',
				hostedSessions.submitPay
			);
			if ( core_gateway_params.threeDsEnabled ) {
				hostedSessions.$wcForm.on(
					'checkout_place_order_success',
					hostedSessions.process3DsAuthentication
				);
			}
			return;
		}

		const $order_review_form = jQuery( 'form#order_review' );
		if ( $order_review_form.length ) {
			hostedSessions.$wcForm = $order_review_form;
			hostedSessions.$wcForm.on( 'submit', hostedSessions.submitPay );
			return;
		}

		const $payment_form = jQuery( 'form#add_payment_method' );
		if ( $payment_form.length ) {
			hostedSessions.$wcForm = $payment_form;
			hostedSessions.$wcForm.on( 'submit', hostedSessions.submitPay );
		}
	},

	preventPropagation( e ) {
		e.stopImmediatePropagation();
		e.stopPropagation();
	},

	initHostedSession() {
		if ( ! hostedSessions.isWooBlocks() ) {
			jQuery( document.body ).off(
				'change',
				`input[name="payment_method"], input[name="radio-control-wc-payment-method-options"], input[name="wc-${ hostedSessions.pluginPrefix }-payment-token"]`,
				hostedSessions.initHostedSession
			);
			jQuery( document.body ).on(
				'change',
				`input[name="payment_method"], input[name="radio-control-wc-payment-method-options"], input[name="wc-${ hostedSessions.pluginPrefix }-payment-token"]`,
				hostedSessions.initHostedSession
			);
		}

		// The card fields are new or gone, and a card the old ones were storing will never get its answer.
		if (
			! jQuery( hostedSessions.fields().card.number ).data(
				'configured-scope'
			)
		) {
			// Nor are they ready to be stored: what was typed in the old ones must not ask for it.
			hostedSessions.dirtyFields = {};
			hostedSessions.handlePaymentResponse( {
				status: 'fields_removed',
			} );
		}

		if ( ! hostedSessions.isPaymentMethodSelected() ) {
			return;
		}

		const savedToken = hostedSessions.isSavedToken();
		const wasSavedToken = !! hostedSessions.selectedTokenId;
		hostedSessions.selectedTokenId = savedToken;
		if ( !! savedToken ) {
			hostedSessions.dcc.maybeTriggerCurrencyConversion();
			return;
		}

		// Configure each rendered set of fields once per scope. After a session reset the old fields stay until
		// update_checkout renders new ones, which both the payment method change and updated_checkout then
		// configure: twice leaves every field with two iframes, and a stale attempt leaves a scope the fields
		// never answer. The change fires before updated_checkout re-reads the attempt, so read it here too.
		const renderedAttempt = jQuery(
			`#${ hostedSessions.pluginPrefix }_session_attempt`
		).val();
		if ( renderedAttempt ) {
			hostedSessions.sessionIdAttempt = renderedAttempt;
		}
		const $numberField = jQuery( hostedSessions.fields().card.number );
		if (
			! hostedSessions.isWooBlocks() &&
			( ! $numberField.length ||
				$numberField.data( 'configured-scope' ) ===
					hostedSessions.paymentScope() )
		) {
			if ( wasSavedToken ) {
				hostedSessions.dcc.maybeTriggerCurrencyConversion();
			}
			return;
		}
		$numberField.data( 'configured-scope', hostedSessions.paymentScope() );

		hostedSessions.dcc.setQuoteArea( '' );
		hostedSessions.dcc.setQuoteId( '' );
		hostedSessions.blockFieldset();

		// The fields stay blocked until MPGS reports them initialized. If a card
		// field iframe fails to load (MPGS answers 500), that callback never
		// comes and the payer is left on a spinner with no message, so give up
		// after a while and say so.
		clearTimeout( hostedSessions.initWatchdog );
		hostedSessions.initWatchdog = setTimeout(
			hostedSessions.failInitialization,
			hostedSessions.INIT_TIMEOUT_MS
		);
		try {
			PaymentSession.configure(
				{
					session: hostedSessions.sessionId,
					fields: hostedSessions.fields(),
					frameEmbeddingMitigation: [ 'javascript' ],
					callbacks: {
						initialized: ( response ) => {
							clearTimeout( hostedSessions.initWatchdog );
							// The fields that were replaced never answer it: the next one runs for all.
							hostedSessions.runningCheck = null;
							if ( response?.status && response.status !== 'ok' ) {
								hostedSessions.failInitialization();
								// Fields of an expired session fail to initialize.
								hostedSessions.maybeResetExpiredSession();
								return;
							}

							// Do not bubble events related to validation to avoid conflicts with WC core validation
							hostedSessions.$ccFieldset.off(
								'input validate change focusout',
								'.input-text, select, input:checkbox',
								hostedSessions.preventPropagation
							);
							hostedSessions.$ccFieldset.on(
								'input validate change focusout',
								'.input-text, select, input:checkbox',
								hostedSessions.preventPropagation
							);

							// Initial validation of fields
							hostedSessions
								.validateForm()
								.then( ( fieldResults ) => {
									hostedSessions
										.validateCardFields( fieldResults )
										.then( () => {
											hostedSessions.unblockFieldset();
										} );
								} );
						},
						formSessionUpdate: hostedSessions.handlePaymentResponse,
					},
					interaction: {
						displayControl: {
							formatCard: 'EMBOSSED',
							invalidFieldCharacters: 'REJECT',
						},
					},
				},
				hostedSessions.paymentScope()
			);
		} catch ( error ) {
			clearTimeout( hostedSessions.initWatchdog );
			hostedSessions.submitError(
				__(
					'There was an error initializing the payment fields. Please try again.',
					core_gateway_params.textDomain
				)
			);
			return;
		}

		PaymentSession.onChange(
			[
				'card.number',
				'card.securityCode',
				'card.expiryYear',
				'card.expiryMonth',
			],
			function ( fieldSelector, role ) {
				const timeoutBlock = setTimeout( function () {
					// Only block if validation takes too long. Without the card form it would
					// cover the whole payment step, and removed fields never answer.
					if ( hostedSessions.$ccFieldset.is( ':visible' ) ) {
						hostedSessions.blockFieldset();
					}
				}, 100 );

				hostedSessions.dirtyFields[ role ] = true;

				if ( role === 'number' ) {
					hostedSessions.dcc.clearCachedQuote();
				}

				hostedSessions.validateForm().then( ( fieldResults ) => {
					clearTimeout( timeoutBlock ); // If we didn't block yet, cancel it
					hostedSessions.validateCardFields( fieldResults );
				} );
			}
		);

		PaymentSession.onValidityChange(
			[
				'card.number',
				'card.securityCode',
				'card.expiryMonth',
				'card.expiryYear',
			],
			function ( selector, result, role ) {
				if ( role === 'number' ) {
					hostedSessions.dcc.clearCachedQuote();
				}
				hostedSessions.maybeResetPaymentSession( result?.errorReason );
				hostedSessions.processValidatedField( selector, result );
			}
		);

		PaymentSession.onCardTypeChange( ( selector, result ) => {
			hostedSessions.dirtyFields.number = true;
			hostedSessions.dcc.clearCachedQuote();
			hostedSessions.processCardTypeChange( selector, result );
		} );

		PaymentSession.onCardBINChange( () => {
			hostedSessions.dirtyFields.number = true;
			hostedSessions.dcc.clearCachedQuote();
			hostedSessions.validateForm().then( ( fieldResults ) => {
				hostedSessions.validateCardFields( fieldResults );
			} );
		} );
	},

	fields() {
		// Escaped because newer session IDs start with "~", a CSS combinator.
		const field = ( name ) =>
			`#${ CSS.escape(
				`${ hostedSessions.pluginPrefix }-card-${ name }-${ hostedSessions.sessionId }`
			) }`;
		return {
			card: {
				number: field( 'number' ),
				securityCode: field( 'cvc' ),
				expiryMonth: field( 'expiry-month' ),
				expiryYear: field( 'expiry-year' ),
			},
		};
	},

	fieldIsDirty( role ) {
		const roles = typeof role === 'string' ? [ role ] : role;
		for ( const r of roles ) {
			if ( hostedSessions.dirtyFields[ r ] ) {
				return true;
			}
		}
		return false;
	},

	// The gateway script answers only its newest check, and can mix late answers to the
	// one before into it. So run one at a time, and again if another was asked for meanwhile.
	validateForm() {
		return new Promise( ( resolve ) => {
			hostedSessions.waitingForCheck.push( resolve );
			if ( ! hostedSessions.runningCheck ) {
				hostedSessions.runCheck();
			}
		} );
	},

	runCheck() {
		const check = {};
		const asked = hostedSessions.waitingForCheck.length;
		hostedSessions.runningCheck = check;

		PaymentSession.validate( 'card', ( results ) => {
			if ( hostedSessions.runningCheck !== check ) {
				return;
			}

			if (
				hostedSessions.waitingForCheck.length > asked ||
				Object.values( results.card ).some(
					( result ) =>
						result.errorReason === 'AWAITING_SERVER_RESPONSE'
				)
			) {
				hostedSessions.runCheck();
				return;
			}

			hostedSessions.runningCheck = null;
			hostedSessions.waitingForCheck
				.splice( 0 )
				.forEach( ( resolve ) => resolve( results ) );
		} );
	},

	validateCardFields( fieldResults, allowEmpty = true, doDCC = true ) {
		return new Promise( ( resolve ) => {
			const roles = [
				'number',
				'securityCode',
				'expiryMonth',
				'expiryYear',
			];
			let valid = true;
			const errors = [];
			for ( const role of roles ) {
				const fieldSelector = fieldResults.card[ role ]?.selector;
				hostedSessions.maybeResetPaymentSession(
					fieldResults?.card[ role ]?.errorReason
				);

				if (
					! hostedSessions.processValidatedField(
						fieldSelector,
						fieldResults.card[ role ],
						allowEmpty
					)
				) {
					valid = false;

					if (
						typeof core_gateway_params.hostedSessionErrors
							.fields_in_error[ role ] !== 'undefined'
					) {
						errors.push(
							core_gateway_params.hostedSessionErrors
								.fields_in_error[ role ]
						);
					}
				}
			}

			let promise = Promise.resolve();
			if ( doDCC && valid ) {
				promise = hostedSessions.dcc.maybeTriggerCurrencyConversion();
			}

			promise.then( () => {
				hostedSessions.unblockFieldset();
				resolve( {
					valid,
					errors,
				} );
			} );
		} );
	},

	processValidatedField( fieldSelector, result, allowEmpty = true ) {
		const $field = jQuery( fieldSelector ).closest(
			hostedSessions.isWooBlocks()
				? '.wc-block-components-text-input'
				: '.form-row'
		);

		$field.removeClass(
			'woocommerce-invalid woocommerce-validated has-error'
		);

		if ( allowEmpty && result?.errorReason === 'EMPTY' ) {
			// Empty is an error technically, but we're allowing it in this case
			return true;
		} else if ( ! result.isValid ) {
			$field.addClass( 'woocommerce-invalid has-error' );
			return false;
		}
		$field.addClass( 'woocommerce-validated' );
		return true;
	},

	submitPay( event ) {
		if (
			hostedSessions.$wcForm.hasClass( 'is-processing' ) ||
			hostedSessions.$wcForm.hasClass( 'is-processing-3ds' ) ||
			! hostedSessions.isPaymentMethodSelected() ||
			! hostedSessions.selectedField()
		) {
			return;
		}

		if ( core_gateway_params.threeDsEnabled ) {
			jQuery( `#${ hostedSessions.pluginPrefix }_3ds_data` ).val(
				hostedSessions.get3DSData()
			);
		}

		event.preventDefault();

		hostedSessions.$wcForm.addClass( 'is-processing' );
		hostedSessions
			.validatePay()
			.then( hostedSessions.triggerPay )
			.then( hostedSessions.updateFormWithSessionData )
			.then( hostedSessions.submitForm )
			.catch( function ( error ) {
				let message;
				if ( error ) {
					message = error;
				}
				hostedSessions.submitError( message );
			} );

		return false;
	},

	queue: [],

	queuePromise( cb ) {
		const i = new Date().getTime();
		hostedSessions.queue.push( i );
		return new Promise( ( resolve, reject ) => {
			const check = function () {
				if ( hostedSessions.queue[ 0 ] !== i ) {
					setTimeout( check, 100 );
					return;
				}

				hostedSessions.queue.shift();
				const promise = cb();
				promise.then( resolve, reject );
			};
			check();
		} );
	},

	lastSessionUpdateResponse: {},

	updateSession() {
		return hostedSessions.queuePromise( function () {
			const tokenId = hostedSessions.isSavedToken();
			if ( tokenId ) {
				// Only its own answer will do: payment_response may be for a typed card still being stored,
				// and paying with that session charges the typed card.
				return hostedSessions.updateSessionFromToken( tokenId );
			}

			return new Promise( ( resolve, reject ) => {
				try {
					hostedSessions.lastSessionUpdateResponse = {};
					// Not once answered: that would forget what the payer types meanwhile.
					hostedSessions.dirtyFields = {};
					PaymentSession.updateSessionFromForm(
						'card',
						undefined,
						hostedSessions.paymentScope()
					);
				} catch ( error ) {
					reject( error );
					return;
				}

				hostedSessions.$eventProxy.one(
					'payment_response',
					function ( e, response ) {
						if (
							hostedSessions.maybeResetPaymentSession(
								response?.status
							)
						) {
							reject( response );
						}
						hostedSessions.lastSessionUpdateResponse = response;
						resolve( response );
					}
				);
			} );
		} );
	},

	updateSessionFromToken( tokenId ) {
		return new Promise( ( resolve, reject ) => {
			const data = {};
			data[ `${ hostedSessions.pluginPrefix }_token_id` ] = tokenId;

			hostedSessions
				.ajax( 'update_hosted_session_from_token', data )
				.done( function ( res ) {
					if ( ! res?.success ) {
						reject( res?.data?.message );
						return;
					}
					resolve( res.data.response );
				} )
				.fail( function ( xhr ) {
					reject(
						xhr?.responseJSON?.data?.message ||
							__(
								'There was an error with the payment authentication. Please try again.',
								core_gateway_params.textDomain
							)
					);
				} );
		} );
	},

	savingPaymentMethodField() {
		const field = jQuery(
			`#wc-${ hostedSessions.pluginPrefix }-new-payment-method`
		);

		if ( field.length ) {
			return field;
		}
		return false;
	},

	isSavingPaymentMethod() {
		const field = hostedSessions.savingPaymentMethodField();
		if ( field ) {
			return field.is( ':checked' );
		}
		return false;
	},

	validatePay( full = false ) {
		let promise;
		if ( !! hostedSessions.isSavedToken() ) {
			promise = Promise.resolve();
		} else {
			promise = new Promise( ( resolve, reject ) => {
				hostedSessions.validateForm().then( ( results ) => {
					hostedSessions
						.validateCardFields( results, false, false )
						.then( ( result ) => {
							if ( ! result.valid ) {
								if ( ! full ) {
									reject( result.errors );
								}
								reject( result );
							}
							resolve();
						} );
				} );
			} );
		}

		return promise;
	},

	triggerPay() {
		return Promise.resolve()
			.then( function () {
				hostedSessions.blockForm();
				return hostedSessions.updateSession();
			} )
			.then( ( response ) =>
				hostedSessions.dcc.ensureQuote().then( () => response )
			)
			.then( hostedSessions.triggerPayAfterResponse );
	},

	triggerPayAfterResponse( response ) {
		return new Promise( ( resolve, reject ) => {
			let error = false;
			const errors = [];

			if ( ! response.status ) {
				error = `${ core_gateway_params.hostedSessionErrors.default }: ${ response }`;
			} else if ( response.status !== 'ok' ) {
				error = hostedSessions.getSessionError( response );
			} else if (
				! response.session ||
				! response.session.id ||
				! response.session.version
			) {
				error = core_gateway_params.hostedSessionErrors.default;
			} else if (
				response?.sourceOfFunds?.provided?.card &&
				! response.sourceOfFunds.provided.card.securityCode
			) {
				error =
					core_gateway_params.hostedSessionErrors.fields_in_error
						.securityCode;
			}

			if ( error ) {
				errors.push( error );
			}

			const dccErrors =
				hostedSessions.dcc.validateCurrencyConversionData();
			if ( dccErrors.length ) {
				errors.push( ...dccErrors );
			}

			if ( errors.length ) {
				reject( errors );
				return;
			}

			const data = {};
			data[ `${ hostedSessions.pluginPrefix }_session_id` ] =
				response.session.id;
			data[ `${ hostedSessions.pluginPrefix }_session_version` ] =
				response.session.version;
			if ( core_gateway_params.threeDsEnabled ) {
				data[ `${ hostedSessions.pluginPrefix }_3ds_data` ] =
					hostedSessions.get3DSData();
			}

			const dccData = hostedSessions.dcc.getCurrencyConversionData();
			for ( const key in dccData ) {
				data[ key ] = dccData[ key ];
			}

			if (
				core_gateway_params.threeDsEnabled &&
				! hostedSessions.isCheckout()
			) {
				const isChangePayment = hostedSessions.isChangePayment();
				let orderId = 'add_payment_method';
				const maybeOrderId = hostedSessions.getCurrentOrderId();
				if ( maybeOrderId ) {
					orderId = maybeOrderId;
				}

				data.order_id = orderId || '';
				data.order_key = hostedSessions.getCurrentOrderKey();
				if ( isChangePayment ) {
					data.change_payment_method = true;
				}

				const savingPaymentMethod =
					hostedSessions.isSavingPaymentMethod();
				if ( savingPaymentMethod ) {
					const key = hostedSessions
						.savingPaymentMethodField()
						.attr( 'name' );
					data[ key ] = 'true';
				}

				// The server remembers it for the 3DS return, which posts no fields.
				data[ `wc-${ hostedSessions.pluginPrefix }-payment-token` ] =
					hostedSessions.isSavedToken() || 'new';

				hostedSessions
					.execute3DsAuthentication( data )
					.then( ( threedsResponseData ) => {
						resolve( threedsResponseData );
					} )
					.catch( ( threedsErrorMessage ) => {
						reject( threedsErrorMessage );
					} );
				return;
			}

			resolve( data );
		} );
	},

	updateFormWithSessionData( data ) {
		return new Promise( ( resolve ) => {
			for ( const key in data ) {
				const field = jQuery( `#${ key }` );
				if ( field.length ) {
					field.val( data[ key ] );
				}
			}
			resolve( data );
		} );
	},

	handlePaymentResponse( response ) {
		hostedSessions.$eventProxy.trigger( 'payment_response', [ response ] );
	},

	isPaymentMethodSelected() {
		if ( ! hostedSessions.isWooBlocks() ) {
			return (
				hostedSessions.$ccFieldset &&
				jQuery( `#payment_method_${ hostedSessions.pluginPrefix }` ).is(
					':checked'
				)
			);
		}
		return (
			wp.data.select( 'wc/store/payment' ).getActivePaymentMethod() ===
			hostedSessions.pluginPrefix
		);
	},

	selectedField() {
		return hostedSessions.$ccFieldset
			? hostedSessions.$ccFieldset.data( 'field-type' )
			: null;
	},

	isSavedToken() {
		let tokenId;
		if ( ! hostedSessions.isWooBlocks() ) {
			if (
				! jQuery(
					`#payment_method_${ hostedSessions.pluginPrefix }`
				).is( ':checked' )
			) {
				return false;
			}

			const paymentToken = jQuery(
				`input[name="wc-${ hostedSessions.pluginPrefix }-payment-token"]`
			).filter( ':checked' );

			if ( ! paymentToken.length ) {
				return false;
			}

			tokenId = paymentToken.val();
		} else {
			if (
				wp.data
					.select( 'wc/store/payment' )
					.getActivePaymentMethod() !== hostedSessions.pluginPrefix
			) {
				return false;
			}

			const paymentMethodData = wp.data
				.select( 'wc/store/payment' )
				.getPaymentMethodData();

			if ( typeof paymentMethodData?.token === 'undefined' ) {
				return false;
			}

			tokenId = paymentMethodData.token;
		}

		if ( tokenId.length === 0 ) {
			return false;
		}

		if ( tokenId === 'new' ) {
			return false;
		}

		return tokenId;
	},

	// The server checks it for guest orders, as WooCommerce's pay page does.
	getCurrentOrderKey() {
		return new URLSearchParams( window.location.search ).get( 'key' ) || '';
	},

	isChangePayment() {
		return jQuery( 'input[name="woocommerce_change_payment"]' ).length > 0;
	},

	getCurrentOrderId() {
		const orderId = false;
		const orderField = jQuery(
			`#${ hostedSessions.pluginPrefix }_order_id`
		);
		if ( orderField.length ) {
			return parseInt( orderField.val(), 10 );
		}
		return orderId;
	},

	isAddPaymentMethod() {
		return jQuery( 'form#add_payment_method' ).length > 0;
	},

	isCheckout() {
		return (
			jQuery( 'form.woocommerce-checkout, form.wc-block-checkout__form' )
				.length > 0
		);
	},

	paymentScope() {
		return `new-${ hostedSessions.sessionId }-${ hostedSessions.sessionIdAttempt }`;
	},

	getSessionError( response ) {
		if (
			! response.status ||
			! core_gateway_params.hostedSessionErrors[ response.status ]
		) {
			return core_gateway_params.hostedSessionErrors.default;
		}

		if (
			typeof core_gateway_params.hostedSessionErrors[
				response.status
			] === 'object'
		) {
			if (
				response.errors &&
				core_gateway_params.hostedSessionErrors[ response.status ][
					Object.keys( response.errors ).shift()
				]
			) {
				return core_gateway_params.hostedSessionErrors[
					response.status
				][ Object.keys( response.errors ).shift() ];
			}
			return core_gateway_params.hostedSessionErrors.default;
		}

		return (
			core_gateway_params.hostedSessionErrors[ response.status ] +
			( response.errors.message ? `: ${ response.errors.message }` : '' )
		);
	},

	maybeResetPaymentSession( reason ) {
		if ( typeof reason === 'undefined' || reason === null ) {
			return false;
		}

		const invalidSessionCodes = [
			'SESSION_AUTHENTICATION_LIMIT_EXCEEDED',
			'SYSTEM_ERROR',
			'NOT_AUTHORIZED',
			'TIMEOUT',
		];

		if ( invalidSessionCodes.includes( reason.toUpperCase() ) ) {
			hostedSessions.resetPaymentSession();
			return true;
		}

		// An expired session reports the card as NOT_SUPPORTED, as does a card brand the merchant does not accept.
		if ( reason.toUpperCase() === 'NOT_SUPPORTED' ) {
			hostedSessions.maybeResetExpiredSession();
		}
		return false;
	},

	sessionStatusCheckedAt: 0,

	maybeResetExpiredSession() {
		// Once a minute at most: every field validation lands here while the card is unsupported.
		if ( Date.now() - hostedSessions.sessionStatusCheckedAt < 60000 ) {
			return;
		}
		hostedSessions.sessionStatusCheckedAt = Date.now();

		hostedSessions
			.ajax( 'hosted_session_status', {
				[ `${ hostedSessions.pluginPrefix }_session_id` ]:
					hostedSessions.sessionId,
			} )
			.done( function ( res ) {
				if ( res?.expired ) {
					hostedSessions.resetPaymentSession();
				}
			} );
	},

	resettingSession: false,

	resetPaymentSession() {
		// Every field of a dead session reports it, often in the same tick: one replacement is enough.
		if ( hostedSessions.resettingSession ) {
			return;
		}
		hostedSessions.resettingSession = true;
		hostedSessions.blockFieldset();
		debounce( function () {
			if (
				! hostedSessions.isPaymentMethodSelected() ||
				! hostedSessions.selectedField()
			) {
				hostedSessions.resettingSession = false;
				hostedSessions.unblockFieldset();
				return;
			}

			hostedSessions
				.ajax( 'reset_hosted_session', {} )
				.done( function ( res ) {
					hostedSessions.setSessionId( res );
					hostedSessions.submitError(
						core_gateway_params.hostedSessionErrors.session_expired
					);
					// Classic checkout re-initializes from the payment box update_checkout renders with the new session.
					if ( hostedSessions.isWooBlocks() ) {
						hostedSessions.initHostedSession();
					}
				} )
				.always( function () {
					hostedSessions.resettingSession = false;
					hostedSessions.unblockFieldset();
					jQuery( document.body ).trigger( 'update_checkout' );
				} );
		}, 100 )();
	},

	stringifyErrors( error_message, separator = '' ) {
		const errorHTML = [];

		if ( typeof error_message !== 'undefined' ) {
			const errors =
				typeof error_message === 'string'
					? [ error_message ]
					: error_message;

			for ( const message of errors ) {
				errorHTML.push(
					'<div class="woocommerce-error">' + message + '</div>'
				);
			}
		}

		return errorHTML.join( separator );
	},

	submitError( error_message ) {
		jQuery(
			'.woocommerce-NoticeGroup-checkout, .woocommerce-error, .woocommerce-message, .is-error, .is-success'
		).remove();

		const errorHTML = hostedSessions.stringifyErrors( error_message );

		if ( errorHTML !== '' ) {
			hostedSessions.$wcForm.prepend(
				'<div class="woocommerce-NoticeGroup woocommerce-NoticeGroup-checkout">' +
					errorHTML +
					'</div>'
			);
			hostedSessions.scrollToNotices();
		}

		hostedSessions.unblockFieldset();
		hostedSessions.unblockForm();
		hostedSessions.$wcForm
			.find( '.input-text, select, input:checkbox' )
			.trigger( 'validate' )
			.trigger( 'blur' );

		if ( errorHTML !== '' ) {
			jQuery( document.body ).trigger( 'checkout_error', [ errorHTML ] );
			if ( hostedSessions.isWooBlocks() ) {
				hostedSessions.$wcForm.trigger( 'checkout_error', [
					errorHTML,
				] );
			}
		}
	},

	submitForm() {
		if ( hostedSessions.isWooBlocks() ) {
			// TODO: Deprecated, remove in future versions
			hostedSessions.$wcForm.trigger( 'submit_payment' );
		} else {
			hostedSessions.$wcForm.trigger( 'submit' );
		}
	},

	scrollToNotices() {
		let scrollElement = jQuery(
			'.woocommerce-NoticeGroup-updateOrderReview, .woocommerce-NoticeGroup-checkout'
		);

		if ( ! scrollElement.length ) {
			scrollElement = jQuery( 'form.checkout' );
		}

		// WooCommerce defines scroll_to_notices on DOM ready, after an error during page load can fire.
		if ( typeof jQuery.scroll_to_notices === 'function' ) {
			jQuery.scroll_to_notices( scrollElement );
		} else if ( scrollElement.length ) {
			scrollElement[ 0 ].scrollIntoView( { behavior: 'smooth' } );
		}
	},

	blockForm() {
		if (
			hostedSessions.$wcForm &&
			typeof jQuery( hostedSessions.$wcForm ).block === 'function'
		) {
			hostedSessions.$wcForm.block( {
				message: null,
				overlayCSS: {
					background: '#fff',
					opacity: 0.6,
				},
			} );
		}
	},

	unblockForm() {
		if ( hostedSessions.$wcForm ) {
			hostedSessions.$wcForm.removeClass( 'is-processing' );
			if ( typeof hostedSessions.$wcForm.unblock === 'function' ) {
				hostedSessions.$wcForm.unblock();
			} else if (
				jQuery( hostedSessions.$wcForm ).unblock === 'function'
			) {
				jQuery( hostedSessions.$wcForm ).unblock();
			}
		}
	},

	INIT_TIMEOUT_MS: 30000,

	failInitialization() {
		clearTimeout( hostedSessions.initWatchdog );
		hostedSessions.unblockFieldset();
		hostedSessions.submitError(
			__(
				'The payment form could not be loaded. Please refresh the page and try again.',
				core_gateway_params.textDomain
			)
		);
	},

	blockFieldset() {
		if (
			hostedSessions.$ccFieldset &&
			typeof jQuery( hostedSessions.$ccFieldset ).block === 'function' &&
			jQuery( hostedSessions.$ccFieldset ).is( ':visible' )
		) {
			hostedSessions.$ccFieldset.block( {
				message: null,
				overlayCSS: {
					background: '#fff',
					opacity: 0.6,
				},
			} );
		} else {
			const $paymentWrapper = jQuery(
				'#payment, .wc-block-checkout__payment-method'
			);
			if (
				$paymentWrapper.length &&
				typeof jQuery( $paymentWrapper ).block === 'function'
			) {
				$paymentWrapper.block( {
					message: null,
					overlayCSS: {
						background: '#fff',
						opacity: 0.6,
					},
				} );
			}
		}
	},

	unblockFieldset() {
		if (
			hostedSessions.$ccFieldset &&
			typeof jQuery( hostedSessions.$ccFieldset ).unblock === 'function'
		) {
			jQuery( hostedSessions.$ccFieldset ).unblock();
		}

		const $paymentWrapper = jQuery(
			'#payment, .wc-block-checkout__payment-method'
		);
		if (
			$paymentWrapper.length &&
			typeof jQuery( $paymentWrapper ).unblock === 'function'
		) {
			$paymentWrapper.unblock();
		}
	},

	processCardTypeChange( selector, result ) {
		const $cardField = jQuery( selector );
		$cardField.removeClass( supportedLogos().join( ' ' ) );
		if ( result.status !== 'SUPPORTED' ) {
			return;
		}

		const cardLogo = getCardLogo( result.brand );
		if ( cardLogo !== 'unknown' ) {
			$cardField.addClass( cardLogo );
		}
	},

	isWooBlocks() {
		return (
			hostedSessions.$wcForm &&
			hostedSessions.$wcForm.hasClass( 'wc-block-checkout__form' )
		);
	},

	setSessionId( sessionId ) {
		hostedSessions.sessionId = sessionId;
		jQuery( `#${ hostedSessions.pluginPrefix }_session_id` ).val(
			sessionId
		);
	},

	getSessionId() {
		if ( hostedSessions.sessionId ) {
			return hostedSessions.sessionId;
		}
		hostedSessions.sessionId = jQuery(
			`#${ hostedSessions.pluginPrefix }_session_id`
		).val();
		return hostedSessions.sessionId;
	},

	setSessionVersion( sessionVersion ) {
		jQuery( `#${ hostedSessions.pluginPrefix }_session_version` ).val(
			sessionVersion
		);
	},

	getSessionVersion() {
		return jQuery(
			`#${ hostedSessions.pluginPrefix }_session_version`
		).val();
	},

	get3DSData() {
		return core_gateway_params.threeDsEnabled
			? JSON.stringify( {
					colorDepth: window.screen.colorDepth,
					javaScriptEnabled: true,
					language: window.navigator.language,
					screenHeight: window.screen.height,
					screenWidth: window.screen.width,
					timeZone: new Date().getTimezoneOffset(),
			  } )
			: '';
	},

	process3DsAuthentication( e, result ) {
		if ( ! result[ `${ hostedSessions.pluginPrefix }_3ds` ] ) {
			return true;
		}

		const data = JSON.parse(
			result[ `${ hostedSessions.pluginPrefix }_3ds` ]
		);

		hostedSessions.process3DsAuthenticationRedirect( data );

		return true;
	},

	process3DsAuthenticationAsync( result ) {
		return new Promise( ( resolve ) => {
			if ( ! result[ `${ hostedSessions.pluginPrefix }_3ds` ] ) {
				resolve();
				return;
			}

			const data = JSON.parse(
				result[ `${ hostedSessions.pluginPrefix }_3ds` ]
			);

			hostedSessions
				.process3DsAuthenticationRedirect( data )
				.then( resolve );
		} );
	},

	process3DsAuthenticationRedirect( data ) {
		return new Promise( ( resolve ) => {
			if ( ! Object.keys( data ).length ) {
				resolve();
				return;
			}

			const action = data.action;

			hostedSessions.$wcForm.addClass( 'is-processing-3ds' );

			const $threeDsForm = jQuery( '<form />', {
				id: `${ hostedSessions.pluginPrefix }-3ds-form`,
				name: `${ hostedSessions.pluginPrefix }-3ds-form`,
				method: 'post',
				action,
			} );

			jQuery( document.body ).append( $threeDsForm );

			Object.keys( data ).forEach( ( key ) => {
				if ( key !== 'action' ) {
					$threeDsForm.append(
						jQuery( '<input />', {
							type: 'hidden',
							name: key,
							value: data[ key ],
						} )
					);
				}
			} );

			$threeDsForm.trigger( 'submit' );
		} );
	},

	execute3DsAuthentication( data ) {
		return new Promise( ( resolve, reject ) => {
			hostedSessions
				.ajax( 'authenticate_payer', data )
				.done( function ( res ) {
					if ( ! res?.success ) {
						reject(
							res?.data?.message ||
								__(
									'There was an error with the payment authentication. Please try again.',
									core_gateway_params.textDomain
								)
						);
						return;
					}

					if (
						res?.success === true &&
						typeof res.data === 'undefined'
					) {
						resolve( data );
						return;
					}

					if (
						typeof res?.data[
							`${ hostedSessions.pluginPrefix }_3ds`
						] === 'undefined'
					) {
						reject(
							__(
								'There was an error with the payment authentication. Please try again.',
								core_gateway_params.textDomain
							)
						);
						return;
					}

					const threeDSdata =
						JSON.parse(
							res?.data[ `${ hostedSessions.pluginPrefix }_3ds` ]
						) || {};

					hostedSessions
						.process3DsAuthenticationRedirect( threeDSdata || {} )
						.then( function () {
							// Note: This will be reached if there's no redirect required, which means we bubble up the data received originally.
							resolve( data );
						} )
						.catch( reject );
				} )
				.fail( function ( xhr ) {
					reject(
						xhr?.responseJSON?.data?.message ||
							__(
								'There was an error with the payment authentication. Please try again.',
								core_gateway_params.textDomain
							)
					);
				} );
		} );
	},

	/**
	 * Absorb a refreshed AJAX nonce from a response's X-Payment-Core-Nonce header.
	 *
	 * @param {Object} xhr jqXHR object.
	 */
	absorbNonce( xhr ) {
		const fresh = xhr?.getResponseHeader?.( 'X-Payment-Core-Nonce' );
		if ( fresh ) {
			core_gateway_params.ajaxNonce = fresh;
		}
	},

	/**
	 * POST to a WC-AJAX endpoint with the shared nonce, absorbing the refreshed
	 * nonce from every response and self-healing a stale-nonce 403 by retrying
	 * once. A 403 invalid_nonce is returned BEFORE the handler runs, so the retry
	 * cannot double-execute the action.
	 *
	 * @param {string} method WC-AJAX action (without prefix).
	 * @param {Object} data   POST data.
	 * @return {Promise} Resolves with ( res, status, xhr ); rejects with xhr.
	 */
	ajax( method, data = {} ) {
		const deferred = jQuery.Deferred();
		const attempt = ( isRetry ) => {
			data.nonce = core_gateway_params.ajaxNonce;
			jQuery
				.ajax( {
					url: getWcAjaxUrl( method, hostedSessions.pluginPrefix ),
					method: 'POST',
					data,
				} )
				.done( function ( res, status, xhr ) {
					hostedSessions.absorbNonce( xhr );
					deferred.resolve( res, status, xhr );
				} )
				.fail( function ( xhr ) {
					hostedSessions.absorbNonce( xhr );
					if (
						! isRetry &&
						xhr?.status === 403 &&
						xhr?.responseJSON?.data?.code === 'invalid_nonce'
					) {
						attempt( true );
						return;
					}
					deferred.reject( xhr );
				} );
		};
		attempt( false );
		return deferred.promise();
	},

	dcc: {
		checked: false,
		requesting: false,
		requestAgain: false,
		currentNumber: null,
		currentQuote: false,
		currentQuoteKey: false,

		setQuoteId( requestId ) {
			return hostedSessions.dcc.getQuoteIdField().val( requestId );
		},

		getQuoteIdField() {
			return jQuery( `#${ hostedSessions.pluginPrefix }_dcc_request_id` );
		},

		setQuoteArea( html ) {
			const $dccWrapper = hostedSessions.dcc.getQuoteArea();
			if ( $dccWrapper.length ) {
				if ( $dccWrapper.data( 'offer-text' ) !== html ) {
					$dccWrapper.data( 'offer-text', html );
					$dccWrapper.html( html );
				}
			}
		},

		getQuoteArea( clean = false ) {
			const $dccWrapper = jQuery(
				`#${ hostedSessions.pluginPrefix }_currency_conversion`
			);

			if ( $dccWrapper.length && clean ) {
				hostedSessions.dcc.setQuoteArea( '' );
			}
			return $dccWrapper;
		},

		maybeTriggerCurrencyConversion() {
			if ( ! core_gateway_params.dccEnabled ) {
				return Promise.resolve();
			}

			if ( hostedSessions.isChangePayment() ) {
				// There's no point in showing DCC offers when changing payment methods
				return Promise.resolve();
			}

			if ( hostedSessions.dcc.requesting ) {
				hostedSessions.dcc.requestAgain = true;
				return hostedSessions.dcc.requestPromise || Promise.resolve();
			}

			const $dccWrapper = hostedSessions.dcc.getQuoteArea();

			if ( ! $dccWrapper.length ) {
				return Promise.resolve();
			}

			const $dccRequestId = hostedSessions.dcc.getQuoteIdField();

			if ( ! $dccRequestId.length ) {
				return Promise.resolve();
			}

			hostedSessions.dcc.requesting = true;
			hostedSessions.dcc.requestAgain = false;

			// Clean any previously set quotes
			hostedSessions.dcc.setQuoteArea( '' );
			hostedSessions.dcc.setQuoteId( '' );

			hostedSessions.blockFieldset();

			const quotedTokenId = hostedSessions.selectedTokenId;
			let quotePromise;

			if ( !! quotedTokenId ) {
				quotePromise =
					hostedSessions.dcc.requestCurrencyConversionQuoteSavedToken(
						quotedTokenId
					);
			} else {
				quotePromise =
					hostedSessions.dcc.requestCurrencyConversionQuote();
			}

			hostedSessions.dcc.requestPromise = quotePromise
				.then( function ( res ) {
					// Quote handled in the promise.
					if ( res.offerText.length === 0 ) {
						res.offerText =
							'<input type="hidden" name="dccOfferState" value="Unavailable" />';
					}
					hostedSessions.dcc.setQuoteArea( res.offerText );
					hostedSessions.dcc.setQuoteId( res.requestId );
				} )
				.catch( () => {
					hostedSessions.dcc.setQuoteArea( '' );
					hostedSessions.dcc.setQuoteId( '' );
				} )
				.finally( function () {
					hostedSessions.unblockFieldset();
					hostedSessions.dcc.requesting = false;
				} )
				.then( () => {
					// The payer edited the card or picked another one meanwhile: get that card's quote.
					if (
						hostedSessions.dcc.requestAgain ||
						hostedSessions.selectedTokenId !== quotedTokenId
					) {
						return hostedSessions.dcc.maybeTriggerCurrencyConversion();
					}
				} );

			return hostedSessions.dcc.requestPromise;
		},

		// The offer can be missing at Place order, e.g. when WooCommerce re-rendered the
		// payment box over it. Get the quote then, so the payer still has to answer it.
		ensureQuote() {
			if (
				! core_gateway_params.dccEnabled ||
				hostedSessions.dcc.getQuoteIdField().val()
			) {
				return Promise.resolve();
			}

			return hostedSessions.dcc.maybeTriggerCurrencyConversion();
		},

		getCachedQuote( key ) {
			if (
				key === hostedSessions.dcc.currentQuoteKey &&
				hostedSessions.dcc.currentQuote !== false
			) {
				return hostedSessions.dcc.currentQuote;
			}
			return false;
		},

		cacheQuote( key, quote ) {
			if ( typeof quote === 'undefined' ) {
				return hostedSessions.dcc.getCachedQuote( key );
			}

			hostedSessions.dcc.currentQuoteKey = key;
			hostedSessions.dcc.currentQuote = quote;

			return hostedSessions.dcc.currentQuote;
		},

		clearCachedQuote() {
			hostedSessions.dcc.currentQuoteKey = false;
			hostedSessions.dcc.currentQuote = false;
		},

		requestCurrencyConversionQuote() {
			return new Promise( function ( resolve, reject ) {
				let promise;
				if (
					hostedSessions.fieldIsDirty( [
						'number',
						'expiryMonth',
						'expiryYear',
					] ) ||
					// The last answer may have refused the code, half typed.
					( hostedSessions.fieldIsDirty( 'securityCode' ) &&
						hostedSessions.lastSessionUpdateResponse?.status !==
							'ok' )
				) {
					promise = hostedSessions.updateSession();
				} else {
					promise = Promise.resolve(
						hostedSessions.lastSessionUpdateResponse
					);
				}
				promise
					.then( function ( response ) {
						if ( ! response?.status || response.status !== 'ok' ) {
							return reject();
						}

						if (
							! response?.session?.id ||
							! response?.session?.version
						) {
							return reject();
						}

						if (
							! response?.sourceOfFunds?.provided?.card?.number
						) {
							return reject();
						}

						const currentNumber =
							response.sourceOfFunds.provided.card.number;

						const cached =
							hostedSessions.dcc.getCachedQuote( currentNumber );
						if ( cached ) {
							return resolve( cached );
						}

						hostedSessions.dcc.clearCachedQuote();

						jQuery
							.ajax( {
								url: core_gateway_params.dccRequestEndpoint,
								method: 'POST',
								headers: {
									Authorization: `Basic ${ btoa(
										`merchant.${ core_gateway_params.merchantId }:${ response.session.id }`
									) }`,
									'Content-Type': 'application/json',
									Accept: 'application/json',
								},
								data: JSON.stringify( {
									apiOperation: 'PAYMENT_OPTIONS_INQUIRY',
									session: {
										id: response.session.id,
										version: response.session.version,
									},
								} ),
							} )
							.done( function ( res ) {
								if (
									! res?.paymentTypes?.card
										?.currencyConversion?.requestId
								) {
									return reject();
								}

								const conversionQuote =
									res.paymentTypes.card?.currencyConversion;

								return resolve(
									hostedSessions.dcc.cacheQuote(
										currentNumber,
										{
											requestId:
												conversionQuote.requestId,
											offerText:
												conversionQuote.offerText || '',
										}
									)
								);
							} )
							.fail( reject );
					} )
					.catch( reject );
			} );
		},

		getCurrencyConversionDataRaw() {
			const dccData = {};

			if ( ! core_gateway_params.dccEnabled ) {
				return dccData;
			}

			const $dccRequestId = hostedSessions.dcc.getQuoteIdField();
			if ( ! $dccRequestId.length || $dccRequestId.val().length === 0 ) {
				return dccData;
			}

			dccData.dccRequestId = $dccRequestId.val();

			const $dccOfferState = jQuery( 'input[name="dccOfferState"]' );
			if (
				$dccOfferState.length === 1 &&
				$dccOfferState.is( '[type="hidden"]' )
			) {
				dccData.dccOfferState = $dccOfferState.val();
			} else if ( $dccOfferState.length > 1 ) {
				if ( $dccOfferState.filter( ':checked' ).length ) {
					dccData.dccOfferState = $dccOfferState
						.filter( ':checked' )
						.val();
				} else {
					dccData.dccOfferState = false;
				}
			} else {
				dccData.dccOfferState = false;
			}

			return dccData;
		},

		getCurrencyConversionData() {
			const dccData = {};

			if ( ! core_gateway_params.dccEnabled ) {
				return dccData;
			}

			const rawData = hostedSessions.dcc.getCurrencyConversionDataRaw();
			if ( ! rawData.dccRequestId ) {
				return dccData;
			}

			dccData[ `${ hostedSessions.pluginPrefix }_dcc_request_id` ] =
				rawData.dccRequestId;
			if ( rawData.dccOfferState !== false ) {
				dccData.dccOfferState = rawData.dccOfferState;
			}

			return dccData;
		},

		validateCurrencyConversionData() {
			const errors = [];

			if ( ! core_gateway_params.dccEnabled ) {
				return errors;
			}

			const data = hostedSessions.dcc.getCurrencyConversionDataRaw();

			if ( ! data?.dccRequestId ) {
				return errors;
			}

			if ( data?.dccOfferState === false ) {
				errors.push(
					__(
						'Please select whether you want to accept or reject the currency conversion offer.',
						core_gateway_params.textDomain
					)
				);
			}

			return errors;
		},

		requestCurrencyConversionQuoteSavedToken( tokenId ) {
			return new Promise( function ( resolve, reject ) {
				if ( ! tokenId ) {
					return;
				}

				const cached = hostedSessions.dcc.getCachedQuote( tokenId );
				if ( cached ) {
					return resolve( cached );
				}

				hostedSessions.dcc.clearCachedQuote();

				const data = {
					token_id: tokenId,
					nonce: core_gateway_params.dccNonce,
				};

				const orderId = hostedSessions.getCurrentOrderId() || undefined;
				if ( orderId ) {
					data.order_id = orderId;
					data.order_key = hostedSessions.getCurrentOrderKey();
				}

				jQuery
					.ajax( {
						url: getWcAjaxUrl(
							'dcc_quote',
							hostedSessions.pluginPrefix
						),
						method: 'POST',
						data,
					} )
					.done( function ( res ) {
						// An empty offer still has a requestId the payment must
						// return with uptake NOT_AVAILABLE; keep it, as the
						// entered-card path does.
						if ( ! res?.success || ! res?.data?.requestId ) {
							return reject();
						}

						return resolve(
							hostedSessions.dcc.cacheQuote( tokenId, {
								requestId: res.data.requestId,
								offerText: res.data.offerText || '',
							} )
						);
					} )
					.fail( reject );
			} );
		},
	},
};

export default hostedSessions;
