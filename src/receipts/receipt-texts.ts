/**
 * The texts of the receipts, one catalog per language. English defines the keys; every other language must name every
 * key (the type checks it), so no receipt mixes languages. A later kind of receipt adds its keys to all four catalogs.
 * The texts are drawn with the PDF standard fonts, which encode Windows-1252 (WinAnsi): every character of a text must
 * be in that set (a test checks it).
 *
 * `{page}` and `{pages}` in `footer.page` are replaced by the renderer.
 */
const EN = {
  'title.chainTransaction': 'Transaction receipt',

  'field.reference': 'Receipt number',
  'field.issuedAt': 'Issued on',
  'field.status': 'Status',
  'field.wallet': 'Wallet reference',
  'field.network': 'Network',
  'field.asset': 'Asset',
  'field.type': 'Transaction type',
  'field.transactionTime': 'Transaction time',
  'field.transactionId': 'Transaction ID',
  'field.blockHeight': 'Block',
  'field.blockHash': 'Block hash',
  'field.confirmations': 'Confirmations',

  'status.confirmed': 'Confirmed',
  'status.pending': 'Pending (not confirmed yet)',

  'type.incoming': 'Incoming payment',
  'type.outgoing': 'Outgoing payment',
  'type.self': 'Transfer between own addresses',

  'value.notInBlock': 'Not in a block yet',
  'value.blockTimeUnknown': 'Block time not known yet',

  'section.amounts': 'Amounts',
  'section.valuation': 'Valuation',
  'section.chainTransaction': 'Blockchain transaction',
  'section.notes': 'Notes',

  'table.description': 'Description',
  'table.amount': 'Amount',
  'table.value': 'Value',

  'line.received': 'Received',
  'line.sentTo': 'Sent to',
  'line.sentFrom': 'Sent from',
  'line.otherRecipients': 'Further recipients (combined)',
  'line.transferred': 'Transferred between own addresses',
  'line.networkFee': 'Network fee',
  'line.netChange': 'Net change of the wallet',

  'valuation.rate': 'Exchange rate',
  'valuation.priceTime': 'Price as of',
  'valuation.source': 'Price source',
  'valuation.source.storedHistory': 'Price history stored by the wallet service',
  'valuation.missing': 'Fiat value',
  'valuation.missing.noPriceAtTime': 'Not stated: no price is stored for the time of the transaction.',
  'valuation.missing.notConfirmed': 'Not stated: the transaction is not confirmed yet and has no time.',
  'valuation.missing.noTransactionTime': 'Not stated: the time of the block is not known yet.',
  'valuation.missing.testNetwork': 'Not stated: the coins of a test network have no market value.',

  'note.ownView':
    'Amounts are stated from the point of view of this wallet: a credit increases, a debit decreases its balance.',
  'note.records':
    'Generated from the records of the wallet service. Fiat values are the amounts multiplied by the stated exchange rate, rounded to two decimals.',
  'note.ownPartOnly':
    'This wallet did not fund every input of the transaction, or its fee is not known yet: listed is only what the addresses of this wallet sent and received, without recipients and network fee.',
  'note.pending': 'The transaction is not confirmed yet. Until it is in a block it can still be replaced or dropped.',
  'note.testNetwork': 'Test network: its coins have no market value.',

  // The receipt of a business transaction of DFX (src/business-receipts/business-receipt.ts).
  'title.businessTransaction': 'Receipt of a DFX transaction',
  'field.completedAt': 'Completed on',
  'field.paymentMethod': 'Payment method',
  'field.dfxReference': 'DFX reference',
  'field.dfxState': 'Status at DFX',
  'field.dfxReason': 'Reason given by DFX',
  'field.updatedAt': 'Last updated',
  'field.direction': 'Direction',
  'field.walletAmount': 'Amount of this wallet',
  'field.blockTime': 'Block time',
  'field.dataSource': 'Data source',
  'status.waiting': 'Waiting',
  'status.processing': 'Processing',
  'status.completed': 'Completed',
  'status.failed': 'Failed',
  'status.returned': 'Returned',
  'status.unassigned': 'Not assigned yet',
  'type.business.buy': 'Buy at DFX',
  'type.business.sell': 'Sale at DFX',
  'type.business.swap': 'Swap at DFX',
  'type.business.deposit': 'Bank deposit at DFX',
  'type.business.referral': 'Referral reward from DFX',
  'paymentMethod.bank': 'Bank transfer',
  'paymentMethod.instant': 'Instant bank transfer',
  'paymentMethod.card': 'Card',
  'paymentMethod.crypto': 'Crypto',
  'direction.in': 'Incoming',
  'direction.out': 'Outgoing',
  'direction.self': 'Between own addresses',
  'value.reportedByDfx': 'Reported by DFX',
  'section.dfxTransaction': 'DFX transaction',
  'line.paidToDfx': 'Paid to DFX',
  'line.receivedFromDfx': 'Received from DFX',
  'line.bankDeposit': 'Bank deposit',
  'line.chargeback': 'Returned',
  'line.reward': 'Referral reward',
  'line.feeDfx': 'DFX fee (included)',
  'line.feePayoutNetwork': 'Payout network fee (included)',
  'line.feeBank': 'Bank fee (included)',
  'line.feePlatform': 'Platform fee (included)',
  'valuation.source.dfxTransaction': 'Exchange rate of the DFX transaction',
  'valuation.source.faceValue': 'Face value (amount in the receipt currency)',
  'valuation.missing.notCompleted': 'Not stated: the transaction is not completed.',
  'note.businessView':
    'Amounts are stated as DFX reported the transaction, from the point of view of this wallet: a credit increases, a debit decreases its holdings.',
  'note.feesIncluded':
    'The fees of DFX are part of the amount paid; they are listed for information and not deducted again. A network fee of the wallet is paid on top.',
  'note.notCompleted': 'The transaction is not completed: its amounts can still change, and no fiat value is stated.',
  'note.partlyValued':
    'Not every amount has a price in the receipt currency at the time of the transaction: amounts without a price are listed without a value.',

  'footer.generatedOn': 'Generated on',
  'footer.page': 'Page {page} of {pages}',
} as const;

export type ReceiptTextKey = keyof typeof EN;

type Catalog = Readonly<Record<ReceiptTextKey, string>>;

const DE: Catalog = {
  'title.chainTransaction': 'Transaktionsbeleg',

  'field.reference': 'Belegnummer',
  'field.issuedAt': 'Ausgestellt am',
  'field.status': 'Status',
  'field.wallet': 'Wallet-Referenz',
  'field.network': 'Netzwerk',
  'field.asset': 'Asset',
  'field.type': 'Art der Transaktion',
  'field.transactionTime': 'Zeitpunkt der Transaktion',
  'field.transactionId': 'Transaktions-ID',
  'field.blockHeight': 'Block',
  'field.blockHash': 'Block-Hash',
  'field.confirmations': 'Bestätigungen',

  'status.confirmed': 'Bestätigt',
  'status.pending': 'Ausstehend (noch nicht bestätigt)',

  'type.incoming': 'Eingehende Zahlung',
  'type.outgoing': 'Ausgehende Zahlung',
  'type.self': 'Übertrag zwischen eigenen Adressen',

  'value.notInBlock': 'Noch in keinem Block',
  'value.blockTimeUnknown': 'Blockzeit noch nicht bekannt',

  'section.amounts': 'Beträge',
  'section.valuation': 'Bewertung',
  'section.chainTransaction': 'Blockchain-Transaktion',
  'section.notes': 'Hinweise',

  'table.description': 'Beschreibung',
  'table.amount': 'Betrag',
  'table.value': 'Wert',

  'line.received': 'Erhalten',
  'line.sentTo': 'Gesendet an',
  'line.sentFrom': 'Gesendet von',
  'line.otherRecipients': 'Weitere Empfänger (zusammengefasst)',
  'line.transferred': 'Übertragen zwischen eigenen Adressen',
  'line.networkFee': 'Netzwerkgebühr',
  'line.netChange': 'Nettoveränderung der Wallet',

  'valuation.rate': 'Wechselkurs',
  'valuation.priceTime': 'Kurs vom',
  'valuation.source': 'Kursquelle',
  'valuation.source.storedHistory': 'Vom Wallet-Dienst gespeicherter Kursverlauf',
  'valuation.missing': 'Wert in Fiat',
  'valuation.missing.noPriceAtTime': 'Nicht angegeben: Für den Zeitpunkt der Transaktion ist kein Kurs gespeichert.',
  'valuation.missing.notConfirmed':
    'Nicht angegeben: Die Transaktion ist noch nicht bestätigt und hat noch keinen Zeitpunkt.',
  'valuation.missing.noTransactionTime': 'Nicht angegeben: Der Zeitpunkt des Blocks ist noch nicht bekannt.',
  'valuation.missing.testNetwork': 'Nicht angegeben: Die Coins eines Testnetzwerks haben keinen Marktwert.',

  'note.ownView': 'Beträge aus Sicht dieser Wallet: Eine Gutschrift erhöht, eine Belastung verringert ihr Guthaben.',
  'note.records':
    'Erstellt aus den Daten des Wallet-Dienstes. Fiat-Werte sind die Beträge mal dem angegebenen Wechselkurs, auf zwei Stellen gerundet.',
  'note.ownPartOnly':
    'Diese Wallet hat nicht alle Eingänge der Transaktion finanziert, oder ihre Gebühr ist noch nicht bekannt: Aufgeführt ist nur, was die Adressen dieser Wallet gesendet und erhalten haben, ohne Empfänger und Netzwerkgebühr.',
  'note.pending':
    'Die Transaktion ist noch nicht bestätigt. Bis sie in einem Block ist, kann sie noch ersetzt oder verworfen werden.',
  'note.testNetwork': 'Testnetzwerk: Seine Coins haben keinen Marktwert.',

  'title.businessTransaction': 'Beleg einer DFX-Transaktion',
  'field.completedAt': 'Abgeschlossen am',
  'field.paymentMethod': 'Zahlungsart',
  'field.dfxReference': 'DFX-Referenz',
  'field.dfxState': 'Status bei DFX',
  'field.dfxReason': 'Grund laut DFX',
  'field.updatedAt': 'Zuletzt aktualisiert',
  'field.direction': 'Richtung',
  'field.walletAmount': 'Betrag dieser Wallet',
  'field.blockTime': 'Blockzeit',
  'field.dataSource': 'Datenquelle',
  'status.waiting': 'Wartend',
  'status.processing': 'In Bearbeitung',
  'status.completed': 'Abgeschlossen',
  'status.failed': 'Fehlgeschlagen',
  'status.returned': 'Zurückerstattet',
  'status.unassigned': 'Noch nicht zugeordnet',
  'type.business.buy': 'Kauf bei DFX',
  'type.business.sell': 'Verkauf bei DFX',
  'type.business.swap': 'Tausch bei DFX',
  'type.business.deposit': 'Bankeinzahlung bei DFX',
  'type.business.referral': 'Empfehlungsprämie von DFX',
  'paymentMethod.bank': 'Banküberweisung',
  'paymentMethod.instant': 'Sofortüberweisung',
  'paymentMethod.card': 'Karte',
  'paymentMethod.crypto': 'Krypto',
  'direction.in': 'Eingehend',
  'direction.out': 'Ausgehend',
  'direction.self': 'Zwischen eigenen Adressen',
  'value.reportedByDfx': 'Von DFX gemeldet',
  'section.dfxTransaction': 'DFX-Transaktion',
  'line.paidToDfx': 'An DFX bezahlt',
  'line.receivedFromDfx': 'Von DFX erhalten',
  'line.bankDeposit': 'Bankeinzahlung',
  'line.chargeback': 'Zurückerstattet',
  'line.reward': 'Empfehlungsprämie',
  'line.feeDfx': 'DFX-Gebühr (enthalten)',
  'line.feePayoutNetwork': 'Auszahlungsgebühr (enthalten)',
  'line.feeBank': 'Bankgebühr (enthalten)',
  'line.feePlatform': 'Plattformgebühr (enthalten)',
  'valuation.source.dfxTransaction': 'Wechselkurs der DFX-Transaktion',
  'valuation.source.faceValue': 'Nennwert (Betrag in der Belegwährung)',
  'valuation.missing.notCompleted': 'Nicht angegeben: Die Transaktion ist nicht abgeschlossen.',
  'note.businessView':
    'Beträge so, wie DFX die Transaktion gemeldet hat, aus Sicht dieser Wallet: Eine Gutschrift erhöht, eine Belastung verringert ihren Bestand.',
  'note.feesIncluded':
    'Die Gebühren von DFX sind im bezahlten Betrag enthalten; sie sind zur Information aufgeführt und nicht nochmals abgezogen. Eine Netzwerkgebühr der Wallet kommt hinzu.',
  'note.notCompleted':
    'Die Transaktion ist nicht abgeschlossen: Ihre Beträge können sich noch ändern, und es ist kein Fiat-Wert angegeben.',
  'note.partlyValued':
    'Nicht jeder Betrag hat zum Zeitpunkt der Transaktion einen Kurs in der Belegwährung: Beträge ohne Kurs sind ohne Wert aufgeführt.',

  'footer.generatedOn': 'Erstellt am',
  'footer.page': 'Seite {page} von {pages}',
};

const FR: Catalog = {
  'title.chainTransaction': 'Justificatif de transaction',

  'field.reference': 'Numéro du justificatif',
  'field.issuedAt': 'Émis le',
  'field.status': 'Statut',
  'field.wallet': 'Référence du portefeuille',
  'field.network': 'Réseau',
  'field.asset': 'Actif',
  'field.type': 'Type de transaction',
  'field.transactionTime': 'Date de la transaction',
  'field.transactionId': 'ID de transaction',
  'field.blockHeight': 'Bloc',
  'field.blockHash': 'Hash du bloc',
  'field.confirmations': 'Confirmations',

  'status.confirmed': 'Confirmée',
  'status.pending': 'En attente (pas encore confirmée)',

  'type.incoming': 'Paiement entrant',
  'type.outgoing': 'Paiement sortant',
  'type.self': 'Transfert entre ses propres adresses',

  'value.notInBlock': 'Pas encore dans un bloc',
  'value.blockTimeUnknown': 'Heure du bloc pas encore connue',

  'section.amounts': 'Montants',
  'section.valuation': 'Évaluation',
  'section.chainTransaction': 'Transaction blockchain',
  'section.notes': 'Remarques',

  'table.description': 'Description',
  'table.amount': 'Montant',
  'table.value': 'Valeur',

  'line.received': 'Reçu',
  'line.sentTo': 'Envoyé à',
  'line.sentFrom': 'Envoyé depuis',
  'line.otherRecipients': 'Autres destinataires (regroupés)',
  'line.transferred': 'Transféré entre ses propres adresses',
  'line.networkFee': 'Frais de réseau',
  'line.netChange': 'Variation nette du portefeuille',

  'valuation.rate': 'Taux de change',
  'valuation.priceTime': 'Cours du',
  'valuation.source': 'Source du cours',
  'valuation.source.storedHistory': 'Historique des cours enregistré par le service du portefeuille',
  'valuation.missing': 'Valeur en monnaie fiduciaire',
  'valuation.missing.noPriceAtTime': "Non indiquée : aucun cours n'est enregistré pour la date de la transaction.",
  'valuation.missing.notConfirmed': "Non indiquée : la transaction n'est pas encore confirmée et n'a pas de date.",
  'valuation.missing.noTransactionTime': "Non indiquée : la date du bloc n'est pas encore connue.",
  'valuation.missing.testNetwork': "Non indiquée : les coins d'un réseau de test n'ont pas de valeur marchande.",

  'note.ownView': 'Montants du point de vue de ce portefeuille : un crédit augmente, un débit diminue son solde.',
  'note.records':
    'Établi à partir des données du service du portefeuille. Les valeurs fiduciaires sont les montants multipliés par le taux de change indiqué, arrondis à deux décimales.',
  'note.ownPartOnly':
    "Ce portefeuille n'a pas financé toutes les entrées de la transaction, ou ses frais ne sont pas encore connus : seuls figurent les montants envoyés et reçus par les adresses de ce portefeuille, sans destinataires ni frais de réseau.",
  'note.pending':
    "La transaction n'est pas encore confirmée. Tant qu'elle n'est pas dans un bloc, elle peut encore être remplacée ou abandonnée.",
  'note.testNetwork': "Réseau de test : ses coins n'ont pas de valeur marchande.",

  'title.businessTransaction': "Justificatif d'une transaction DFX",
  'field.completedAt': 'Terminée le',
  'field.paymentMethod': 'Moyen de paiement',
  'field.dfxReference': 'Référence DFX',
  'field.dfxState': 'Statut chez DFX',
  'field.dfxReason': 'Motif indiqué par DFX',
  'field.updatedAt': 'Dernière mise à jour',
  'field.direction': 'Sens',
  'field.walletAmount': 'Montant de ce portefeuille',
  'field.blockTime': 'Heure du bloc',
  'field.dataSource': 'Source des données',
  'status.waiting': 'En attente',
  'status.processing': 'En cours de traitement',
  'status.completed': 'Terminée',
  'status.failed': 'Échouée',
  'status.returned': 'Remboursée',
  'status.unassigned': 'Pas encore attribuée',
  'type.business.buy': 'Achat chez DFX',
  'type.business.sell': 'Vente chez DFX',
  'type.business.swap': 'Échange chez DFX',
  'type.business.deposit': 'Dépôt bancaire chez DFX',
  'type.business.referral': 'Prime de parrainage de DFX',
  'paymentMethod.bank': 'Virement bancaire',
  'paymentMethod.instant': 'Virement instantané',
  'paymentMethod.card': 'Carte',
  'paymentMethod.crypto': 'Crypto',
  'direction.in': 'Entrant',
  'direction.out': 'Sortant',
  'direction.self': 'Entre ses propres adresses',
  'value.reportedByDfx': 'Signalée par DFX',
  'section.dfxTransaction': 'Transaction DFX',
  'line.paidToDfx': 'Payé à DFX',
  'line.receivedFromDfx': 'Reçu de DFX',
  'line.bankDeposit': 'Dépôt bancaire',
  'line.chargeback': 'Remboursé',
  'line.reward': 'Prime de parrainage',
  'line.feeDfx': 'Frais DFX (inclus)',
  'line.feePayoutNetwork': 'Frais réseau du versement (inclus)',
  'line.feeBank': 'Frais bancaires (inclus)',
  'line.feePlatform': 'Frais de plateforme (inclus)',
  'valuation.source.dfxTransaction': 'Taux de change de la transaction DFX',
  'valuation.source.faceValue': 'Valeur nominale (montant dans la monnaie du justificatif)',
  'valuation.missing.notCompleted': "Non indiquée : la transaction n'est pas terminée.",
  'note.businessView':
    'Montants tels que DFX a signalé la transaction, du point de vue de ce portefeuille : un crédit augmente, un débit diminue ses avoirs.',
  'note.feesIncluded':
    "Les frais de DFX sont compris dans le montant payé ; ils figurent à titre d'information et ne sont pas déduits une seconde fois. Des frais de réseau du portefeuille s'y ajoutent.",
  'note.notCompleted':
    "La transaction n'est pas terminée : ses montants peuvent encore changer, et aucune valeur fiduciaire n'est indiquée.",
  'note.partlyValued':
    "Tous les montants n'ont pas de cours dans la monnaie du justificatif à la date de la transaction : les montants sans cours figurent sans valeur.",

  'footer.generatedOn': 'Généré le',
  'footer.page': 'Page {page} sur {pages}',
};

const IT: Catalog = {
  'title.chainTransaction': 'Ricevuta della transazione',

  'field.reference': 'Numero della ricevuta',
  'field.issuedAt': 'Emessa il',
  'field.status': 'Stato',
  'field.wallet': 'Riferimento del wallet',
  'field.network': 'Rete',
  'field.asset': 'Asset',
  'field.type': 'Tipo di transazione',
  'field.transactionTime': 'Data della transazione',
  'field.transactionId': 'ID della transazione',
  'field.blockHeight': 'Blocco',
  'field.blockHash': 'Hash del blocco',
  'field.confirmations': 'Conferme',

  'status.confirmed': 'Confermata',
  'status.pending': 'In sospeso (non ancora confermata)',

  'type.incoming': 'Pagamento in entrata',
  'type.outgoing': 'Pagamento in uscita',
  'type.self': 'Trasferimento tra indirizzi propri',

  'value.notInBlock': 'Non ancora in un blocco',
  'value.blockTimeUnknown': 'Ora del blocco non ancora nota',

  'section.amounts': 'Importi',
  'section.valuation': 'Valutazione',
  'section.chainTransaction': 'Transazione blockchain',
  'section.notes': 'Note',

  'table.description': 'Descrizione',
  'table.amount': 'Importo',
  'table.value': 'Valore',

  'line.received': 'Ricevuto',
  'line.sentTo': 'Inviato a',
  'line.sentFrom': 'Inviato da',
  'line.otherRecipients': 'Altri destinatari (riuniti)',
  'line.transferred': 'Trasferito tra indirizzi propri',
  'line.networkFee': 'Commissione di rete',
  'line.netChange': 'Variazione netta del wallet',

  'valuation.rate': 'Tasso di cambio',
  'valuation.priceTime': 'Corso del',
  'valuation.source': 'Fonte del corso',
  'valuation.source.storedHistory': 'Storico dei corsi salvato dal servizio del wallet',
  'valuation.missing': 'Valore in valuta fiat',
  'valuation.missing.noPriceAtTime': 'Non indicato: nessun corso salvato per la data della transazione.',
  'valuation.missing.notConfirmed': 'Non indicato: la transazione non è ancora confermata e non ha una data.',
  'valuation.missing.noTransactionTime': 'Non indicato: la data del blocco non è ancora nota.',
  'valuation.missing.testNetwork': 'Non indicato: i coin di una rete di test non hanno valore di mercato.',

  'note.ownView': 'Importi dal punto di vista di questo wallet: un accredito aumenta, un addebito riduce il suo saldo.',
  'note.records':
    'Generata dai dati del servizio del wallet. I valori fiat sono gli importi moltiplicati per il tasso di cambio indicato, arrotondati a due decimali.',
  'note.ownPartOnly':
    'Questo wallet non ha finanziato tutti gli input della transazione, oppure la sua commissione non è ancora nota: è indicato solo ciò che gli indirizzi di questo wallet hanno inviato e ricevuto, senza destinatari né commissione di rete.',
  'note.pending':
    'La transazione non è ancora confermata. Finché non è in un blocco può ancora essere sostituita o scartata.',
  'note.testNetwork': 'Rete di test: i suoi coin non hanno valore di mercato.',

  'title.businessTransaction': 'Ricevuta di una transazione DFX',
  'field.completedAt': 'Completata il',
  'field.paymentMethod': 'Metodo di pagamento',
  'field.dfxReference': 'Riferimento DFX',
  'field.dfxState': 'Stato presso DFX',
  'field.dfxReason': 'Motivo indicato da DFX',
  'field.updatedAt': 'Ultimo aggiornamento',
  'field.direction': 'Direzione',
  'field.walletAmount': 'Importo di questo wallet',
  'field.blockTime': 'Ora del blocco',
  'field.dataSource': 'Fonte dei dati',
  'status.waiting': 'In attesa',
  'status.processing': 'In elaborazione',
  'status.completed': 'Completata',
  'status.failed': 'Non riuscita',
  'status.returned': 'Rimborsata',
  'status.unassigned': 'Non ancora assegnata',
  'type.business.buy': 'Acquisto presso DFX',
  'type.business.sell': 'Vendita presso DFX',
  'type.business.swap': 'Scambio presso DFX',
  'type.business.deposit': 'Deposito bancario presso DFX',
  'type.business.referral': 'Premio di segnalazione da DFX',
  'paymentMethod.bank': 'Bonifico bancario',
  'paymentMethod.instant': 'Bonifico istantaneo',
  'paymentMethod.card': 'Carta',
  'paymentMethod.crypto': 'Cripto',
  'direction.in': 'In entrata',
  'direction.out': 'In uscita',
  'direction.self': 'Tra indirizzi propri',
  'value.reportedByDfx': 'Segnalata da DFX',
  'section.dfxTransaction': 'Transazione DFX',
  'line.paidToDfx': 'Pagato a DFX',
  'line.receivedFromDfx': 'Ricevuto da DFX',
  'line.bankDeposit': 'Deposito bancario',
  'line.chargeback': 'Rimborsato',
  'line.reward': 'Premio di segnalazione',
  'line.feeDfx': 'Commissione DFX (inclusa)',
  'line.feePayoutNetwork': 'Comm. di rete versamento (incl.)',
  'line.feeBank': 'Commissione bancaria (inclusa)',
  'line.feePlatform': 'Comm. piattaforma (inclusa)',
  'valuation.source.dfxTransaction': 'Tasso di cambio della transazione DFX',
  'valuation.source.faceValue': 'Valore nominale (importo nella valuta della ricevuta)',
  'valuation.missing.notCompleted': 'Non indicato: la transazione non è completata.',
  'note.businessView':
    'Importi come DFX ha segnalato la transazione, dal punto di vista di questo wallet: un accredito aumenta, un addebito riduce le sue disponibilità.',
  'note.feesIncluded':
    "Le commissioni di DFX sono comprese nell'importo pagato; sono indicate a titolo informativo e non vengono dedotte di nuovo. Una commissione di rete del wallet si aggiunge.",
  'note.notCompleted':
    'La transazione non è completata: i suoi importi possono ancora cambiare e non è indicato alcun valore fiat.',
  'note.partlyValued':
    'Non tutti gli importi hanno un corso nella valuta della ricevuta alla data della transazione: gli importi senza corso sono indicati senza valore.',

  'footer.generatedOn': 'Generata il',
  'footer.page': 'Pagina {page} di {pages}',
};

export const RECEIPT_TEXTS: Readonly<Record<'de' | 'en' | 'fr' | 'it', Catalog>> = Object.freeze({
  de: DE,
  en: EN,
  fr: FR,
  it: IT,
});
