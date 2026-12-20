# DC-002 endpoint coverage

All paths are relative to `/api/v1`. Generated from the contract definitions. Examples are synthetic.

| Method | Path | Input schema | Success schema | Source |
|---|---|---|---|---|
| GET | /me | No body / empty query | 200 UserProfile | Section 8 |
| PATCH | /me | ProfilePatch | 200 UserProfile | Section 8 |
| POST | /tasks | TaskCreateRequest | 201 Task | Section 8 |
| GET | /tasks | TaskQuery | 200 TaskPage | Section 8 |
| GET | /tasks/{id} | No body / empty query | 200 TaskDetail | Section 8 |
| PATCH | /tasks/{id} | TaskPatch | 200 Task | Section 8 |
| DELETE | /tasks/{id} | DeleteQuery | 204 No body | Section 8 |
| POST | /tasks/{id}/classify | ClassifyRequest | 200 Classification | Section 8 |
| POST | /tasks/{id}/clarify | ClarifyRequest | 200 ClarifyResult | Section 8 |
| PATCH | /tasks/{id}/priority | PriorityPatch | 200 Classification | Section 8 |
| GET | /availability | DateRange | 200 AvailabilityPage | Section 8 |
| POST | /availability | AvailabilityCreate | 201 Availability | Section 8 |
| DELETE | /availability/{id} | DeleteQuery | 204 No body | Section 8 |
| GET | /schedule | DateRange | 200 SchedulePage | Section 8 |
| POST | /schedule | ScheduleCreate | 201 ScheduleBlock | Section 8 |
| PATCH | /schedule/{id} | SchedulePatch | 200 ScheduleBlock | Section 8 |
| DELETE | /schedule/{id} | ScheduleDeleteQuery | 204 No body | Section 8 |
| POST | /plans | PlanCreate | 200 PlanProposal | Section 8 |
| POST | /plans/{id}/apply | PlanApply | 200 AppliedPlan | Section 8 |
| POST | /transcriptions | TranscriptionUpload | 200 Transcription | Section 8 |
| POST | /commands/interpret | CommandInterpret | 200 CommandDraft | Section 8 |
| PATCH | /commands/{id} | CommandPatch | 200 CommandDraft | Section 8 |
| POST | /commands/{id}/confirm | CommandConfirm | 200 CommandResult | Section 8 |
| GET | /lists | No body / empty query | 200 ListPage | List additions |
| POST | /lists | ListCreate | 201 List | List additions |
| PATCH | /lists/{id} | ListPatch | 200 List | List additions |
| DELETE | /lists/{id} | ListDeleteQuery | 204 No body | List additions |
| GET | /jobs/{id} | No body / empty query | 200 Job | Section 18 |
| DELETE | /jobs/{id} | No body / empty query | 200 Job | Section 18 |
| GET | /consents | No body / empty query | 200 Consent | Section 18 |
| PATCH | /consents | ConsentPatch | 200 Consent | Section 18 |
| GET | /organizations | No body / empty query | 200 OrganizationPage | Section 8 |
| POST | /organizations | OrganizationCreate | 201 Organization | Section 8 |
| GET | /organizations/{id} | No body / empty query | 200 Organization | Section 8 |
| GET | /organizations/{id}/members | No body / empty query | 200 OrganizationMemberPage | Section 8 |
| PATCH | /organizations/{id}/members/{user_id} | OrganizationMemberPatch | 200 OrganizationMember | Section 8 |
| DELETE | /organizations/{id}/members/{user_id} | No body / empty query | 204 No body | Section 8 |
| GET | /organizations/{id}/invitations | No body / empty query | 200 OrganizationInvitationPage | Section 8 |
| POST | /organizations/{id}/invitations | OrganizationInvitationCreate | 201 OrganizationInvitationCreated | Section 8 |
| DELETE | /organizations/{id}/invitations/{invitation_id} | No body / empty query | 204 No body | Section 8 |
| POST | /organization-invitations/accept | OrganizationInvitationAccept | 200 Organization | Section 8 |
| POST | /organizations/{id}/ownership-transfer | OrganizationOwnershipTransfer | 200 Organization | Section 8 |
| PATCH | /organizations/{id}/seats | OrganizationSeatsPatch | 200 Organization | Section 8 |
| GET | /organizations/{id}/contract | No body / empty query | 200 OrganizationContract | Section 8 |
| GET | /organizations/{id}/invoice-claims | No body / empty query | 200 InvoiceClaimPage | Section 8 |
| POST | /organizations/{id}/invoice-claims | InvoiceClaimCreate | 201 InvoiceClaim | Section 8 |
| GET | /finance/invoice-claims | No body / empty query | 200 FinanceInvoiceClaimPage | Section 8 |
| GET | /organizations/{id}/budget | No body / empty query | 200 OrganizationBudgetReport | Section 8 |
| GET | /organizations/{id}/budget/export | No body / empty query | 200 OrganizationBudgetExport | Section 8 |
| GET | /organizations/{id}/budget/me | No body / empty query | 200 OrganizationSeatBudget | Section 8 |
| PUT | /finance/organizations/{id}/budget | OrganizationBudgetSet | 200 OrganizationBudgetConfig | Section 8 |
| PUT | /finance/organizations/{id}/contract | ContractTerms | 200 OrganizationContract | Section 8 |
| POST | /finance/invoice-claims/{claim_id}/decision | ContractDecision | 200 OrganizationContract | Section 8 |
| POST | /finance/organizations/{id}/contract/suspend | ContractSuspend | 200 OrganizationContract | Section 8 |
| POST | /finance/organizations/{id}/contract/reinstate | No body / empty query | 200 OrganizationContract | Section 8 |
| GET | /finance/organizations/{id}/contract-audit | No body / empty query | 200 ContractAuditPage | Section 8 |
| GET | /entitlements | No body / empty query | 200 Entitlements | Section 8 |
| POST | /entitlements/verify | PurchaseProof | 200 Entitlements | Section 8 |
| POST | /entitlements/restore | RestoreRequest | 200 Entitlements | Section 8 |
| GET | /wallet | No body / empty query | 200 WalletView | Section 8 |
| POST | /wallet/purchases | PurchaseProof | 200 WalletPurchaseResult | Section 8 |
| GET | /wallet/packs | No body / empty query | 200 TopUpPackPage | Section 8 |
| GET | /usage | No body / empty query | 200 Usage | Section 8 |
| GET | /templates | No body / empty query | 200 TemplateCatalog | Section 8 |
| GET | /template-packs | No body / empty query | 200 TemplatePackList | Section 8 |
| POST | /template-packs/purchases | PurchaseProof | 200 TemplatePackPurchaseResult | Section 8 |
| POST | /template-packs/restore | RestoreRequest | 200 TemplatePackRestoreResult | Section 8 |
| GET | /templates/{id} | No body / empty query | 200 TemplateDetail | Section 8 |
| POST | /templates/{id}/preview | TemplatePreviewRequest | 200 TemplatePreview | Section 8 |
| GET | /template-imports | No body / empty query | 200 TemplateImportPage | Section 8 |
| POST | /template-imports | TemplateImportRequest | 201 TemplateImport | Section 8 |
| POST | /template-imports/{id}/undo | No body / empty query | 200 TemplateUndo | Section 8 |
| GET | /referrals | ReferralStatusQuery | 200 ReferralStatus | Section 8 |
| POST | /referrals/code | ReferralCodeEntry | 200 ReferralCodeAccepted | Section 8 |
| POST | /referrals/redemptions | ReferralRedeemRequest | 200 ReferralOffer | Section 8 |
| POST | /account/deletion | DeletionRequest | 202 DeletionReceipt | Section 18 |
| POST | /account/deletion-requests | PublicDeletionRequest | 202 PublicDeletionAcknowledgment | Section 18 |
| POST | /account/deletion-requests/verify | PublicDeletionVerify | 202 DeletionReceipt | Section 18 |
| GET | /account/deletion-requests/{receipt_id} | No body / empty query | 200 DeletionReceipt | Section 18 |
