# Stateless API on Fargate behind a private load balancer, plus the two one-off tasks.
resource "aws_cloudwatch_log_group" "app" {
  name              = "/${local.name}/app"
  retention_in_days = var.environment == "production" ? 30 : 7
}

resource "aws_ecs_cluster" "main" { name = local.name }

resource "aws_iam_role" "execution" {
  name               = "${local.name}-app-execution"
  assume_role_policy = local.ecs_trust
}
resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
resource "aws_iam_role_policy" "execution" {
  name = "read-app-secrets"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue"]
      Resource = concat([aws_secretsmanager_secret.database_url.arn], local.openai_needed ? [aws_secretsmanager_secret.openai.arn] : [])
    }]
  })
}
# The running code calls no AWS service yet, so its role has no permissions.
resource "aws_iam_role" "task" {
  name               = "${local.name}-app-task"
  assume_role_policy = local.ecs_trust
}

locals {
  ecs_trust = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ecs-tasks.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })

  api_environment = {
    NODE_ENV                      = "production"
    API_HOST                      = "0.0.0.0"
    API_PORT                      = "3001"
    ALLOWED_ORIGINS               = "https://${aws_cloudfront_distribution.main.domain_name}"
    SUPABASE_URL                  = var.supabase_url
    SUPABASE_PUBLISHABLE_KEY      = var.supabase_publishable_key
    TRANSCRIPTION_ENABLED         = tostring(var.transcription_enabled)
    TRANSCRIPTION_ALLOWED_OWNERS  = var.transcription_allowed_owners
    COMMANDS_ENABLED              = tostring(var.commands_enabled)
    COMMANDS_ALLOWED_OWNERS       = var.commands_allowed_owners
    OPENAI_MODEL_ID               = var.openai_model_id
    OPENAI_TRANSCRIPTION_MODEL_ID = var.openai_transcription_model_id
    CLASSIFICATION_ENABLED        = tostring(var.classification_enabled)
    CLASSIFICATION_ALLOWED_OWNERS = var.classification_allowed_owners
    PLANPAL_ENV                   = var.environment
    # DC-051: client version policy and server feature switches (docs/architecture/client-compatibility.md).
    CLIENT_MIN_VERSION_IOS        = var.client_min_version_ios
    CLIENT_MIN_VERSION_ANDROID    = var.client_min_version_android
    CLIENT_LATEST_VERSION_IOS     = var.client_latest_version_ios
    CLIENT_LATEST_VERSION_ANDROID = var.client_latest_version_android
    CLIENT_STORE_URL_IOS          = var.client_store_url_ios
    CLIENT_STORE_URL_ANDROID      = var.client_store_url_android
    CLIENT_BLOCKED_BUILDS         = var.client_blocked_builds
    FEATURE_FLAGS                 = var.feature_flags
  }
  database_secret = [{ name = "DATABASE_URL", valueFrom = aws_secretsmanager_secret.database_url.arn }]

  # api serves traffic. migrate runs before every release. maintenance is the daily worker.
  tasks = {
    api = {
      command     = ["node", "apps/api/dist/server.js"]
      environment = local.api_environment
      secrets = concat(local.database_secret,
      local.openai_needed ? [{ name = "OPENAI_API_KEY", valueFrom = aws_secretsmanager_secret.openai.arn }] : [])
      port = 3001
    }
    migrate = {
      command     = ["node", "scripts/db/migrate.mjs"]
      environment = { NODE_ENV = "production" }
      secrets     = local.database_secret
      port        = null
    }
    maintenance = {
      command     = ["node", "apps/api/dist/jobs/classification-refresh.js"]
      environment = { NODE_ENV = "production" }
      secrets     = local.database_secret
      port        = null
    }
    worker = {
      command = ["node", "apps/api/dist/jobs/classification-worker.js"]
      environment = {
        NODE_ENV                      = "production"
        CLASSIFICATION_ENABLED        = tostring(var.classification_enabled)
        CLASSIFICATION_ALLOWED_OWNERS = var.classification_allowed_owners
        CLASSIFIER_MODEL              = var.classifier_model
        PLANPAL_ENV                   = var.environment
      }
      secrets = concat(local.database_secret,
      local.openai_needed ? [{ name = "OPENAI_API_KEY", valueFrom = aws_secretsmanager_secret.openai.arn }] : [])
      port = null
    }
    synthetic = {
      command     = ["node", "apps/api/dist/jobs/synthetic.js"]
      environment = { NODE_ENV = "production", PLANPAL_ENV = var.environment, SYNTHETIC_BASE_URL = "http://${aws_lb.api.dns_name}" }
      secrets     = []
      port        = null
    }
  }
}

resource "aws_ecs_task_definition" "app" {
  for_each                 = local.tasks
  family                   = "${local.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.api_cpu
  memory                   = var.api_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name         = each.key
    image        = var.api_image
    essential    = true
    command      = each.value.command
    environment  = [for key, value in each.value.environment : { name = key, value = value }]
    secrets      = each.value.secrets
    portMappings = each.value.port == null ? [] : [{ containerPort = each.value.port, protocol = "tcp" }]
    logConfiguration = {
      logDriver = "awslogs"
      options   = { awslogs-group = aws_cloudwatch_log_group.app.name, awslogs-region = var.region, awslogs-stream-prefix = each.key }
    }
  }])
  # Old revisions stay registered so a release can be rolled back.
  skip_destroy = var.deletion_protection
}

resource "aws_lb" "api" {
  name                       = local.name
  internal                   = true
  load_balancer_type         = "application"
  security_groups            = [aws_security_group.alb.id]
  subnets                    = aws_subnet.app[*].id
  drop_invalid_header_fields = true
  enable_deletion_protection = var.deletion_protection
}
resource "aws_lb_target_group" "api" {
  name                 = local.name
  port                 = 3001
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = aws_vpc.main.id
  deregistration_delay = 30
  health_check {
    path                = "/health/ready"
    matcher             = "200"
    interval            = 15
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}
resource "aws_lb_listener" "api" {
  load_balancer_arn = aws_lb.api.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
}

resource "aws_ecs_service" "api" {
  name                               = "api"
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = aws_ecs_task_definition.app["api"].arn
  desired_count                      = var.api_min_tasks
  launch_type                        = "FARGATE"
  health_check_grace_period_seconds  = 60
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = aws_subnet.app[*].id
    security_groups  = [aws_security_group.api.id]
    assign_public_ip = false
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = 3001
  }
  # The workflow moves the service to the new revision after migrations; autoscaling owns the count.
  lifecycle { ignore_changes = [task_definition, desired_count] }
  depends_on = [aws_lb_listener.api, aws_db_proxy_target.main, aws_secretsmanager_secret_version.database_url]
}

resource "aws_appautoscaling_target" "api" {
  service_namespace  = "ecs"
  scalable_dimension = "ecs:service:DesiredCount"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.api.name}"
  min_capacity       = var.api_min_tasks
  max_capacity       = var.api_max_tasks
}
resource "aws_appautoscaling_policy" "api_cpu" {
  name               = "${local.name}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.api.service_namespace
  scalable_dimension = aws_appautoscaling_target.api.scalable_dimension
  resource_id        = aws_appautoscaling_target.api.resource_id
  target_tracking_scaling_policy_configuration {
    target_value = 60
    predefined_metric_specification { predefined_metric_type = "ECSServiceAverageCPUUtilization" }
  }
}

resource "aws_iam_role" "scheduler" {
  name = "${local.name}-app-scheduler"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "scheduler.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}
resource "aws_iam_role_policy" "scheduler" {
  name = "run-maintenance"
  role = aws_iam_role.scheduler.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "ecs:RunTask", Resource = [for name in ["maintenance", "synthetic"] : "${aws_ecs_task_definition.app[name].arn_without_revision}:*"] },
      { Effect = "Allow", Action = "iam:PassRole", Resource = [aws_iam_role.execution.arn, aws_iam_role.task.arn] },
    ]
  })
}
# DC-011 daily refresh. It is safe to run twice.
resource "aws_scheduler_schedule" "maintenance" {
  name                         = "${local.name}-maintenance"
  schedule_expression          = "cron(17 2 * * ? *)"
  schedule_expression_timezone = "UTC"
  flexible_time_window { mode = "OFF" }
  target {
    arn      = aws_ecs_cluster.main.arn
    role_arn = aws_iam_role.scheduler.arn
    ecs_parameters {
      task_definition_arn = aws_ecs_task_definition.app["maintenance"].arn_without_revision
      launch_type         = "FARGATE"
      network_configuration {
        subnets          = aws_subnet.app[*].id
        security_groups  = [aws_security_group.api.id]
        assign_public_ip = false
      }
    }
    retry_policy { maximum_retry_attempts = 2 }
  }
}
