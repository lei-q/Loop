package com.acme; // TODO 改成你的根包所在测试包

import com.tngtech.archunit.core.domain.JavaClasses;
import com.tngtech.archunit.core.importer.ImportOption;
import com.tngtech.archunit.junit.AnalyzeClasses;
import com.tngtech.archunit.junit.ArchTest;
import com.tngtech.archunit.lang.ArchRule;
import com.tngtech.archunit.library.freeze.FreezingArchRule;

import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;
import static com.tngtech.archunit.library.dependencies.SlicesRuleDefinition.slices;

/**
 * 架构边界守卫。存量违规用 FreezingArchRule 冻结（记录在 archunit_store），新增违规会让构建失败。
 * 治理掉一处旧违规后，删除 store 里对应记录，债务只减不增。
 */
@AnalyzeClasses(packages = ArchitectureTest.BASE, importOptions = ImportOption.DoNotIncludeTests.class)
class ArchitectureTest {

    static final String BASE = "com.acme";                              // TODO
    static final String[] MODULES = {"order", "payment", "inventory"};  // TODO 你的业务模块

    // 1. 模块之间不得有循环依赖
    @ArchTest
    static final ArchRule no_cycles_between_modules =
            FreezingArchRule.freeze(slices().matching(BASE + ".(*)..").should().beFreeOfCycles());

    // 2. 模块的 internal 包只能被本模块访问；跨模块只能用 api 包
    @ArchTest
    static void internal_is_private_to_module(JavaClasses classes) {
        for (String m : MODULES) {
            FreezingArchRule.freeze(
                    noClasses().that().resideOutsideOfPackage(BASE + "." + m + "..")
                            .should().dependOnClassesThat().resideInAPackage(BASE + "." + m + ".internal..")
                            .as("模块 " + m + " 的 internal 包只能被本模块访问")
            ).check(classes);
        }
    }

    // 3. Controller 不得直接访问 Repository（必须经过 service）
    @ArchTest
    static final ArchRule controllers_do_not_touch_repositories =
            FreezingArchRule.freeze(noClasses().that().haveSimpleNameEndingWith("Controller")
                    .should().dependOnClassesThat().haveSimpleNameEndingWith("Repository"));

    // 4. 领域层不依赖 Web 层
    @ArchTest
    static final ArchRule domain_does_not_depend_on_web =
            FreezingArchRule.freeze(noClasses().that().resideInAPackage("..domain..")
                    .should().dependOnClassesThat().resideInAnyPackage(
                            "org.springframework.web..", "jakarta.servlet..", "..controller.."));

    // 5. 禁止字段注入（可选，随团队规范调整）
    @ArchTest
    static final ArchRule no_field_injection =
            FreezingArchRule.freeze(noClasses().should().beAnnotatedWith("org.springframework.beans.factory.annotation.Autowired")
                    .because("使用构造器注入，依赖关系才可见、可测"));
}
