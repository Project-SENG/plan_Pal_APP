variable "environment" {
  type = string
  validation {
    condition     = contains(["rehearsal", "production"], var.environment)
    error_message = "environment must be rehearsal or production."
  }
}
variable "region" {
  type    = string
  default = "eu-central-1"
}
variable "api_image" {
  type        = string
  description = "Full image reference built from the Dockerfile target \"api\", tagged with the commit."
  validation {
    condition     = can(regex(":[0-9a-f]{40}$|@sha256:[0-9a-f]{64}$", var.api_image))
    error_message = "api_image must be pinned to a 40-character commit tag or a digest."
  }
}
variable "supabase_url" { type = string }
variable "supabase_publishable_key" {
  type        = string
  description = "Publishable (anon) key only. It is public. Never a service-role or secret key."
  validation {
    condition     = !startswith(var.supabase_publishable_key, "sb_secret_")
    error_message = "This is a secret key. Use the publishable key."
  }
}
variable "public_access" {
  type        = bool
  default     = false
  description = "false keeps the CloudFront distribution disabled. Turning it on for production is the owner's release decision."
}

# Sizing. Starting values, not a capacity claim: DC-049 measures and changes them.
variable "api_cpu" { type = number }
variable "api_memory" { type = number }
variable "api_min_tasks" { type = number }
variable "api_max_tasks" { type = number }
variable "db_instance_class" { type = string }
variable "db_storage_gb" { type = number }
variable "db_max_storage_gb" { type = number }
variable "high_availability" {
  type        = bool
  description = "Multi-AZ database, two cache nodes and a NAT gateway in each zone."
}
variable "cache_node_type" { type = string }
variable "deletion_protection" {
  type        = bool
  description = "true for production: database, load balancer and buckets cannot be destroyed by mistake."
}

# Paid AI features stay off until the owner funds them (same settings as .env.example).
variable "transcription_enabled" {
  type    = bool
  default = false
}
variable "transcription_allowed_owners" {
  type    = string
  default = ""
}
variable "commands_enabled" {
  type    = bool
  default = false
}
variable "commands_allowed_owners" {
  type    = string
  default = ""
}
variable "openai_model_id" {
  type    = string
  default = ""
}
variable "openai_transcription_model_id" {
  type    = string
  default = "gpt-transcribe"
}
variable "budget_email" {
  type    = string
  default = ""
}
variable "monthly_budget_usd" {
  type    = number
  default = 0
}

# DC-045 background classification (paid). Off until the owner funds it.
variable "classification_enabled" {
  type    = bool
  default = false
}
variable "classification_allowed_owners" {
  type    = string
  default = ""
}
variable "classifier_model" {
  type    = string
  default = ""
}

# DC-047 paging. Addresses come from the GitHub environment variable ALERT_EMAILS, not from Git.
variable "alert_emails" {
  type    = list(string)
  default = []
}
variable "alert_webhook_url" {
  type    = string
  default = ""
}

# DC-051: minimum-version policy and feature switches. Empty means the API default (docs/architecture/client-compatibility.md).
variable "client_min_version_ios" {
  type    = string
  default = ""
}
variable "client_min_version_android" {
  type    = string
  default = ""
}
variable "client_latest_version_ios" {
  type    = string
  default = ""
}
variable "client_latest_version_android" {
  type    = string
  default = ""
}
variable "client_store_url_ios" {
  type    = string
  default = ""
}
variable "client_store_url_android" {
  type    = string
  default = ""
}
variable "client_blocked_builds" {
  type    = string
  default = ""
}
variable "feature_flags" {
  type    = string
  default = ""
}
