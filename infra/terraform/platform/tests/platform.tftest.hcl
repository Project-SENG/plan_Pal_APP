# Offline checks: AWS is mocked, so this proves the configuration's rules, not that AWS accepts it.
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["eu-central-1a", "eu-central-1b", "eu-central-1c"] }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "000000000000" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/mock" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-central-1:000000000000:loadbalancer/app/mock/0000000000000000" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-central-1:000000000000:targetgroup/mock/0000000000000000" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:eu-central-1:000000000000:secret:mock" }
  }
  mock_resource "aws_cloudfront_distribution" {
    defaults = { domain_name = "mock.cloudfront.net", arn = "arn:aws:cloudfront::000000000000:distribution/MOCK" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:eu-central-1:000000000000:cluster/mock" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:eu-central-1:000000000000:task-definition/mock:1", arn_without_revision = "arn:aws:ecs:eu-central-1:000000000000:task-definition/mock" }
  }
  mock_resource "aws_cloudfront_function" {
    defaults = { arn = "arn:aws:cloudfront::000000000000:function/mock" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::mock" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:eu-central-1:000000000000:mock" }
  }
  mock_resource "aws_cloudwatch_metric_alarm" {
    defaults = { arn = "arn:aws:cloudwatch:eu-central-1:000000000000:alarm:mock" }
  }
  mock_resource "aws_sqs_queue" {
    defaults = { arn = "arn:aws:sqs:eu-central-1:000000000000:mock" }
  }
}
mock_provider "random" {}

variables {
  api_image                = "000000000000.dkr.ecr.eu-central-1.amazonaws.com/planpal-api:0123456789012345678901234567890123456789"
  supabase_url             = "https://example.supabase.co"
  supabase_publishable_key = "sb_publishable_test"
  environment              = "production"
  api_cpu                  = 512
  api_memory               = 1024
  api_min_tasks            = 2
  api_max_tasks            = 6
  db_instance_class        = "db.t4g.medium"
  db_storage_gb            = 50
  db_max_storage_gb        = 200
  high_availability        = true
  cache_node_type          = "cache.t4g.micro"
  deletion_protection      = true
}

run "production_is_private_redundant_and_unpublished" {
  command = apply

  assert {
    condition     = aws_cloudfront_distribution.main.enabled == false
    error_message = "Provisioning must not publish by itself."
  }
  assert {
    condition     = aws_db_instance.main.multi_az && aws_db_instance.main.deletion_protection && !aws_db_instance.main.publicly_accessible
    error_message = "Production database must be Multi-AZ, protected and private."
  }
  assert {
    condition     = aws_lb.api.internal && length(aws_nat_gateway.main) == 2 && aws_ecs_service.api.desired_count >= 2
    error_message = "Load balancer must be private and the API redundant."
  }
  assert {
    condition     = !strcontains(aws_ecs_task_definition.app["api"].container_definitions, random_password.db.result)
    error_message = "The database password must not appear in a task definition."
  }
  assert {
    condition     = !strcontains(aws_ecs_task_definition.app["api"].container_definitions, "OPENAI_API_KEY")
    error_message = "With AI off, no task receives the provider key."
  }
  assert {
    condition     = alltrue([for block in values(aws_s3_bucket_public_access_block.private) : block.restrict_public_buckets && block.block_public_policy])
    error_message = "Buckets must block public access."
  }
}

run "ai_on_gives_the_key_to_the_api_only" {
  command = apply
  variables {
    commands_enabled        = true
    commands_allowed_owners = "00000000-0000-4000-8000-000000000001"
    openai_model_id         = "model"
  }
  assert {
    condition     = strcontains(aws_ecs_task_definition.app["api"].container_definitions, "OPENAI_API_KEY")
    error_message = "The API needs the key when commands are on."
  }
  assert {
    condition     = !strcontains(aws_ecs_task_definition.app["migrate"].container_definitions, "OPENAI_API_KEY") && !strcontains(aws_ecs_task_definition.app["maintenance"].container_definitions, "OPENAI_API_KEY")
    error_message = "Migration and maintenance never receive the key."
  }
}

run "rehearsal_can_be_torn_down" {
  command = apply
  variables {
    environment         = "rehearsal"
    high_availability   = false
    deletion_protection = false
  }
  assert {
    condition     = !aws_db_instance.main.deletion_protection && aws_db_instance.main.skip_final_snapshot && aws_s3_bucket.web.force_destroy
    error_message = "A rehearsal must be removable with one destroy."
  }
  assert {
    condition     = aws_secretsmanager_secret.database_url.recovery_window_in_days == 0 && length(aws_nat_gateway.main) == 1
    error_message = "Rehearsal names must be free again and cost kept low."
  }
}

run "an_unpinned_image_is_refused" {
  command = plan
  variables { api_image = "planpal-api:latest" }
  expect_failures = [var.api_image]
}

run "a_secret_supabase_key_is_refused" {
  command = plan
  variables { supabase_publishable_key = "sb_secret_abc" }
  expect_failures = [var.supabase_publishable_key]
}

run "alarms_page_the_owner_and_the_worker_is_off_by_default" {
  command = apply
  variables { alert_emails = ["owner@example.com"] }
  assert {
    condition     = length(aws_sns_topic_subscription.email) == 1 && length(aws_cloudwatch_metric_alarm.rule) == 13
    error_message = "Every rule except the two classification ones needs an alarm, and someone to page."
  }
  assert {
    condition     = length(aws_ecs_service.worker) == 0
    error_message = "No worker while classification is off."
  }
}

run "classification_adds_the_worker_and_its_alarms" {
  command = apply
  variables {
    classification_enabled        = true
    classification_allowed_owners = "00000000-0000-4000-8000-000000000001"
    classifier_model              = "model"
  }
  assert {
    condition     = length(aws_ecs_service.worker) == 1 && length(aws_cloudwatch_metric_alarm.rule) == 15
    error_message = "The worker needs to run and be watched."
  }
  assert {
    condition     = !strcontains(aws_ecs_task_definition.app["synthetic"].container_definitions, "DATABASE_URL")
    error_message = "The synthetic journey gets no secret."
  }
}
